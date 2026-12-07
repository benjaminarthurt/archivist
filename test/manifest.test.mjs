// The automatic manifest writer, against a stub of the handful of Chrome APIs
// it touches. Timings are shortened through initManifests so the suite runs in
// well under a second.

import assert from 'node:assert/strict';

// ---- a small fake Chrome --------------------------------------------------

const store = {};
export const writes = [];
let nextId = 700;

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const list = typeof keys === 'string' ? [keys] : keys;
        const out = {};
        for (const key of list) if (key in store) out[key] = store[key];
        return out;
      },
      set: async (obj) => Object.assign(store, obj),
      remove: async (key) => {
        delete store[key];
      },
    },
  },
  offscreen: {
    hasDocument: async () => true,
    createDocument: async () => {},
  },
  runtime: {
    sendMessage: async (msg) => {
      if (msg.type !== 'wrap') return { ok: false, error: 'unexpected' };
      return { ok: true, bytes: msg.body.length, mime: msg.mime, blobUrl: `blob:fake/${nextId}`, body: msg.body };
    },
  },
  downloads: {
    download: async (options) => {
      // The blob the worker handed us is the one offscreen just made.
      const body = lastBody;
      writes.push({ ...options, body });
      return (nextId += 1);
    },
    onChanged: { addListener() {} },
  },
};

// The stub above cannot hand the body to downloads.download, so remember it.
let lastBody = '';
const realSend = chrome.runtime.sendMessage;
chrome.runtime.sendMessage = async (msg) => {
  const result = await realSend(msg);
  if (msg.type === 'wrap') lastBody = msg.body;
  return result;
};

const { noteSaved } = await import('../src/history.js');
const {
  cancelManifests,
  flushManifests,
  initManifests,
  pendingHosts,
  scheduleManifest,
} = await import('../src/manifest.js');

// ---- harness --------------------------------------------------------------

let passed = 0;
const fails = [];
async function check(name, fn) {
  writes.length = 0;
  cancelManifests();
  delete store.archiveHistory;
  try {
    await fn();
    passed += 1;
  } catch (error) {
    fails.push(`${name}: ${error.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

initManifests({ folder: () => 'archivist', quiet: 30, maxWait: 120 });

async function save(host, name, at = Date.now()) {
  await noteSaved({
    id: Math.floor(Math.random() * 1e6),
    at,
    url: `https://${host}/photos/${name}`,
    host,
    path: `archivist/${host}/images/${name}`,
    rule: 'Images ≥ 200px',
    mime: 'image/jpeg',
    bytes: 1000,
    state: 'complete',
  });
}

// ---- tests ----------------------------------------------------------------

await check('a burst of files for one host writes one manifest, once it is quiet', async () => {
  await save('birds.test', 'a.jpg');
  scheduleManifest('birds.test');
  await sleep(10);
  await save('birds.test', 'b.jpg');
  scheduleManifest('birds.test');
  await sleep(10);
  await save('birds.test', 'c.jpg');
  scheduleManifest('birds.test');

  assert.equal(writes.length, 0, 'nothing written while files are still arriving');
  await sleep(90);
  assert.equal(writes.length, 1, `expected one write, got ${writes.length}`);
  assert.equal(writes[0].filename, 'archivist/birds.test/archivist-manifest.json');
  assert.equal(writes[0].conflictAction, 'overwrite');
  assert.equal(JSON.parse(writes[0].body).files.length, 3);
});

await check('each host gets its own manifest', async () => {
  await save('birds.test', 'a.jpg');
  await save('cdn.test', 'b.jpg');
  scheduleManifest('birds.test');
  scheduleManifest('cdn.test');
  await sleep(90);

  const names = writes.map((w) => w.filename).sort();
  assert.deepEqual(names, [
    'archivist/birds.test/archivist-manifest.json',
    'archivist/cdn.test/archivist-manifest.json',
  ]);
  // Each one lists only its own host.
  for (const write of writes) {
    const manifest = JSON.parse(write.body);
    assert.equal(manifest.files.length, 1);
    assert.ok(write.filename.includes(manifest.archivist.host));
  }
});

await check('a host that never goes quiet is still written at the cap', async () => {
  await save('busy.test', 'a.jpg');
  scheduleManifest('busy.test');
  // Keep pushing the quiet window back, as a page loading a long gallery does.
  // Twelve files over ~240ms, against a 30ms quiet window and a 120ms cap.
  let duringBurst = 0;
  for (let i = 0; i < 12; i += 1) {
    await sleep(20);
    scheduleManifest('busy.test');
    if (i === 10) duringBurst = writes.length;
  }

  // The cap is what matters: the manifest cannot go stale for the whole burst,
  // and it is not rewritten once per file either.
  assert.ok(duringBurst >= 1, 'the cap should force a write before the burst ends');
  assert.ok(writes.length <= 3, `expected the writes to stay bounded, got ${writes.length}`);
});

await check('flushManifests writes what is waiting, now', async () => {
  await save('birds.test', 'a.jpg');
  scheduleManifest('birds.test');
  assert.deepEqual(pendingHosts(), ['birds.test']);

  await flushManifests();
  assert.equal(writes.length, 1);
  assert.deepEqual(pendingHosts(), []);

  // The timer that was already set must not write it a second time.
  await sleep(90);
  assert.equal(writes.length, 1);
});

await check('cancelManifests drops what is waiting without writing it', async () => {
  await save('birds.test', 'a.jpg');
  scheduleManifest('birds.test');
  cancelManifests();
  await sleep(90);
  assert.equal(writes.length, 0);
  assert.deepEqual(pendingHosts(), []);
});

await check('a host with nothing in the history writes nothing', async () => {
  scheduleManifest('empty.test');
  await sleep(90);
  assert.equal(writes.length, 0);
});

await check('the manifest covers the whole host, not just the new file', async () => {
  await save('birds.test', 'old.jpg', Date.now() - 86_400_000);
  await save('birds.test', 'new.jpg');
  scheduleManifest('birds.test');
  await sleep(90);

  const manifest = JSON.parse(writes[0].body);
  assert.deepEqual(manifest.files.map((f) => f.file), [
    'images/old.jpg',
    'images/new.jpg',
  ]);
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
