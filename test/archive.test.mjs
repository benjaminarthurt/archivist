// The archiver's main path, end to end: a finished request goes in, a file
// comes out of chrome.downloads with the right name and a row in the history.
//
// The unit tests cover whether a rule *should* match; this covers whether the
// code that acts on that answer actually runs.

import assert from 'node:assert/strict';

const store = {};
const downloads = [];
const offscreen = [];
let probeReply = null;
let hlsReply = null;

function event() {
  return { addListener() {}, removeListener() {} };
}

function area() {
  return {
    get: async (keys) => {
      const list = keys === null || keys === undefined ? Object.keys(store) : [].concat(keys);
      const out = {};
      for (const key of list) if (key in store) out[key] = store[key];
      return out;
    },
    set: async (obj) => void Object.assign(store, obj),
    remove: async (key) => void delete store[key],
  };
}

globalThis.chrome = {
  runtime: {
    onConnect: event(),
    onMessage: event(),
    sendMessage: async (msg) => {
      offscreen.push(msg);
      if (msg.type === 'release') return { ok: true };
      if (msg.type === 'hls') return hlsReply;
      return probeReply;
    },
  },
  storage: { local: area(), session: area(), onChanged: event() },
  tabs: { onRemoved: event() },
  downloads: {
    onChanged: event(),
    download: async (options) => {
      downloads.push(options);
      return 400 + downloads.length;
    },
  },
  offscreen: { hasDocument: async () => true, createDocument: async () => {} },
};

const { archiveState, consider, considerStart, initArchive, resetSeen } = await import(
  '../src/archive.js',
);
const { readHistory } = await import('../src/history.js');
const { newRule } = await import('../src/rules.js');

const settle = () => new Promise((r) => setTimeout(r, 30));

async function configure(rule, settings = {}) {
  store.archiveRules = [newRule(rule)];
  store.archiveSettings = {
    enabled: true,
    scope: 'all',
    tabId: null,
    folder: 'archivist',
    // Manifest writing has its own suite; keep this one to the archiver.
    manifest: false,
    ...settings,
  };
  initArchive();
  await settle();
}

const entry = (patch = {}) => ({
  key: 'k1',
  tabId: 7,
  url: 'https://birds.test/photos/finch.jpg',
  kind: 'img',
  mimeType: 'image/jpeg',
  method: 'GET',
  status: 200,
  state: 'done',
  size: 240_000,
  ...patch,
});

let passed = 0;
const fails = [];
async function check(name, fn) {
  downloads.length = 0;
  offscreen.length = 0;
  delete store.archiveHistory;
  // The archiver remembers every URL it has handled, which is the point of it;
  // each test needs that memory empty.
  resetSeen();
  try {
    await fn();
    passed += 1;
  } catch (error) {
    fails.push(`${name}: ${error.message}`);
  }
}

// ---------------------------------------------------------------- the tests

await check('a matching image is fetched, measured and saved', async () => {
  probeReply = {
    ok: true,
    bytes: 214_880,
    mime: 'image/jpeg',
    width: 1600,
    height: 1200,
    thumb: 'data:image/jpeg;base64,AAAA',
    blobUrl: 'blob:fake/1',
  };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(entry());
  await settle();

  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
  assert.equal(downloads[0].filename, 'archivist/birds.test/images/photos/finch.jpg');
  assert.equal(downloads[0].url, 'blob:fake/1');
  assert.equal(downloads[0].conflictAction, 'uniquify');

  const [record] = await readHistory();
  assert.equal(record.url, entry().url);
  assert.equal(record.host, 'birds.test');
  assert.equal(record.path, 'archivist/birds.test/images/photos/finch.jpg');
  assert.equal(record.width, 1600);
  assert.equal(record.thumb, 'data:image/jpeg;base64,AAAA');
  assert.equal(record.state, 'saving');

  assert.equal(archiveState().totals.saved, 1);
});

await check('an image under the floor is measured, then dropped', async () => {
  probeReply = { ok: true, bytes: 820, mime: 'image/png', width: 24, height: 24, blobUrl: 'blob:fake/2' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(entry({ url: 'https://birds.test/icons/pin.png', mimeType: 'image/png' }));
  await settle();

  assert.equal(downloads.length, 0, 'a 24px icon must not be saved');
  assert.deepEqual(await readHistory(), []);
  // The blob it fetched has to be let go of, or the offscreen page grows.
  assert.ok(offscreen.some((m) => m.type === 'release'), 'the rejected blob was never released');
});

await check('a refusal with no deep capture is recorded, not saved', async () => {
  probeReply = { ok: false, error: 'HTTP 403' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(entry());
  await settle();

  assert.equal(downloads.length, 0);
  assert.deepEqual(await readHistory(), []);
  const last = archiveState().log.at(-1);
  assert.equal(last.action, 'failed');
  assert.match(last.detail, /403/);
  assert.match(last.detail, /Deep capture/);
  assert.equal(last.url, entry().url);
});

await check('a request the rules do not want costs nothing', async () => {
  probeReply = { ok: true, bytes: 1, mime: 'text/css', blobUrl: 'blob:fake/3' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(entry({ url: 'https://birds.test/site.css', kind: 'css', mimeType: 'text/css' }));
  await settle();

  assert.equal(offscreen.length, 0, 'a CSS file should never reach the network');
  assert.equal(downloads.length, 0);
});

await check('the same URL is not archived twice', async () => {
  probeReply = { ok: true, bytes: 214_880, mime: 'image/jpeg', width: 1600, height: 1200, blobUrl: 'blob:fake/4' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(entry());
  await settle();
  await consider(entry());
  await settle();

  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
});

await check('a tab-scoped archive ignores other tabs', async () => {
  probeReply = { ok: true, bytes: 214_880, mime: 'image/jpeg', width: 1600, height: 1200, blobUrl: 'blob:fake/5' };
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { scope: 'tab', tabId: 7 },
  );
  await consider(entry({ tabId: 9 }));
  await settle();
  assert.equal(downloads.length, 0, 'a request from another tab was archived');

  await consider(entry({ tabId: 7 }));
  await settle();
  assert.equal(downloads.length, 1);
});

// ---- streamed media, saved when it starts ---------------------------------

// A <video> keeps its request open until playback reaches the end, so this is
// all the archiver gets to work with until then.
const started = (patch = {}) => ({
  key: 'v1',
  tabId: 7,
  url: 'https://birds.test/video/feeder-cam.mp4',
  kind: 'media',
  mimeType: 'video/mp4',
  method: 'GET',
  status: 206,
  state: 'loading',
  // The first range the player asked for: a few seconds of an hour-long file.
  size: 65_536,
  totalBytes: 18_442_111,
  ...patch,
});

const videoReply = {
  ok: true,
  bytes: 18_442_111,
  mime: 'video/mp4',
  width: 1280,
  height: 720,
  duration: 124.8,
  blobUrl: 'blob:fake/v',
};

await check('with the option off, a video that starts is left alone', async () => {
  probeReply = videoReply;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video' });
  await considerStart(started());
  await settle();
  assert.equal(offscreen.length, 0, 'nothing should have been fetched');
  assert.equal(downloads.length, 0);
});

await check('with the option on, it is fetched and saved before playback ends', async () => {
  probeReply = videoReply;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video' }, { eagerMedia: true });
  await considerStart(started());
  await settle();

  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
  assert.equal(downloads[0].filename, 'archivist/birds.test/video/feeder-cam.mp4');
  const [record] = await readHistory();
  assert.equal(record.duration, 124.8);
  assert.equal(record.bytes, 18_442_111);
});

await check('the eager fetch asks the network, not the half-filled cache', async () => {
  probeReply = videoReply;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video' }, { eagerMedia: true });
  await considerStart(started());
  await settle();

  const probe = offscreen.find((m) => m.type === 'probe');
  assert.equal(probe.preferCache, false);
});

await check('a size rule is judged on the whole file, not the first range', async () => {
  probeReply = videoReply;
  // 1 MB floor: the 64 kB first chunk would fail it, the 17.6 MB file passes.
  await configure(
    { name: 'Video', kinds: ['media'], mimeContains: 'video', minBytes: 1_048_576 },
    { eagerMedia: true },
  );
  await considerStart(started());
  await settle();
  assert.equal(downloads.length, 1, 'the video was rejected by its first chunk');
});

await check('with no stated total, the real bytes still decide', async () => {
  probeReply = videoReply;
  await configure(
    { name: 'Video', kinds: ['media'], mimeContains: 'video', minBytes: 1_048_576 },
    { eagerMedia: true },
  );
  // bytes 0-65535/* — a server that will not say how long the file is.
  await considerStart(started({ totalBytes: undefined }));
  await settle();
  assert.equal(downloads.length, 1, 'an unknown total must not reject it outright');
});

await check('a video under the floor is still rejected once measured', async () => {
  probeReply = { ...videoReply, bytes: 4000, duration: 1.2 };
  await configure(
    { name: 'Video', kinds: ['media'], mimeContains: 'video', minBytes: 1_048_576 },
    { eagerMedia: true },
  );
  await considerStart(started({ totalBytes: undefined }));
  await settle();
  assert.equal(downloads.length, 0, 'eager mode must not bypass the rule');
  assert.ok(offscreen.some((m) => m.type === 'release'));
});

await check('finishing the video later does not save it twice', async () => {
  probeReply = videoReply;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video' }, { eagerMedia: true });
  await considerStart(started());
  await settle();
  // Playback reaches the end and the page's own request finally completes.
  await consider(started({ state: 'done', status: 206, size: 18_442_111 }));
  await settle();
  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
});

await check('a still-loading image is not treated as streamed media', async () => {
  probeReply = { ok: true, bytes: 100, mime: 'image/jpeg', width: 10, height: 10, blobUrl: 'blob:x' };
  await configure({ name: 'Everything', kinds: [] }, { eagerMedia: true });
  await considerStart(started({ mimeType: 'image/jpeg', kind: 'img', status: 200 }));
  await settle();
  assert.equal(offscreen.length, 0, 'only media should be acted on early');
});

// ---- images delivered as blob URLs ---------------------------------------
//
// The shape a real site produced: a signed CDN URL fetched by XHR, served from
// the cache, whose bytes the page wraps in a blob URL and hands to an <img>.
// Two rows appear for one picture; only one of them has an address.

const SIGNED =
  'https://cdn3.example.com/4601/9777.jpeg?ngsw-bypass=true&Expires=1797300602' +
  '&Key-Pair-Id=K23PG5J1AWEZX5&Signature=Sg1STWVyutER2TCYW6ro30gmcsYegG';

const blobRow = (patch = {}) => ({
  key: 'b1',
  tabId: 7,
  url: 'blob:https://example.com/23984239874982349823',
  kind: 'img',
  mimeType: 'image/jpeg',
  method: 'GET',
  status: 200,
  state: 'done',
  size: 51_700,
  transferSize: 0,
  ...patch,
});

const xhrRow = (patch = {}) => ({
  key: 'x1',
  tabId: 7,
  url: SIGNED,
  kind: 'fetch',
  mimeType: 'image/jpeg',
  method: 'GET',
  status: 200,
  state: 'done',
  size: 4400,
  // Served from the HTTP cache, so nothing crossed the wire.
  transferSize: 0,
  ...patch,
});

await check('an image fetched by XHR is saved by an image rule', async () => {
  probeReply = { ok: true, bytes: 51_700, mime: 'image/jpeg', width: 1280, height: 960, blobUrl: 'blob:fake/x' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(xhrRow());
  await settle();

  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
  // The signature is gone from the name, so a later visit overwrites nothing.
  assert.equal(downloads[0].filename, 'archivist/cdn3.example.com/images/4601/9777.jpeg');
});

await check('the blob row is logged, not saved', async () => {
  probeReply = { ok: true, bytes: 51_700, mime: 'image/jpeg', width: 1280, height: 960, blobUrl: 'blob:fake/b' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(blobRow());
  await settle();

  assert.equal(offscreen.length, 0, 'a blob URL must never be fetched');
  assert.equal(downloads.length, 0);
  const last = archiveState().log.at(-1);
  assert.equal(last.action, 'skipped');
  assert.match(last.detail, /blob URL/);
  assert.equal(last.url, blobRow().url);
});

await check('one picture, two rows, one file', async () => {
  probeReply = { ok: true, bytes: 51_700, mime: 'image/jpeg', width: 1280, height: 960, blobUrl: 'blob:fake/1' };
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(xhrRow());
  await consider(blobRow());
  await settle();
  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
});

await check('a blob row matching no rule stays quiet', async () => {
  await configure({ name: 'Audio', kinds: ['media'], mimeContains: 'audio' });
  // The log is module state that outlives initArchive(), so count this URL
  // rather than the whole list.
  const before = archiveState().log.filter((e) => e.url === blobRow().url).length;
  await consider(blobRow());
  await settle();
  const after = archiveState().log.filter((e) => e.url === blobRow().url).length;
  assert.equal(after, before, 'an unmatched blob row should not be logged');
});

await check('a cached response is not mistaken for an empty one', async () => {
  probeReply = { ok: true, bytes: 51_700, mime: 'image/jpeg', width: 1280, height: 960, blobUrl: 'blob:fake/c' };
  // minBytes would reject anything judged on transferSize, which is 0 here.
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, minBytes: 1024, folder: 'images' });
  await consider(xhrRow());
  await settle();
  assert.equal(downloads.length, 1, 'a cached file was rejected as too small');
});

// ---- HLS ------------------------------------------------------------------
//
// A playlist is a few hundred bytes of text naming the segments that carry the
// picture. It is archived as the video it stands for, in one file.

const PLAYLIST = 'https://cdn3.example.com/new/4601/9566/9566.m3u8';

const playlistRow = (patch = {}) => ({
  key: 'm1',
  tabId: 7,
  url: PLAYLIST,
  kind: 'fetch',
  mimeType: 'application/vnd.apple.mpegurl',
  method: 'GET',
  status: 200,
  state: 'done',
  transferSize: 0,
  ...patch,
});

const joined = {
  ok: true,
  bytes: 48_221_904,
  mime: 'video/mp4',
  ext: 'mp4',
  segments: 312,
  live: false,
  duration: 1248.5,
  width: 1280,
  height: 720,
  thumb: 'data:image/jpeg;base64,AAAA',
  blobUrl: 'blob:fake/hls',
};

await check('a playlist is archived as one video file', async () => {
  hlsReply = joined;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', minPixels: 200, folder: 'video' });
  await consider(playlistRow());
  await settle();

  assert.equal(downloads.length, 1, `expected one download, got ${downloads.length}`);
  // Named for what was written, not for the .m3u8 that was requested.
  assert.equal(downloads[0].filename, 'archivist/cdn3.example.com/video/new/4601/9566/9566.mp4');
  assert.equal(downloads[0].url, 'blob:fake/hls');

  const [record] = await readHistory();
  assert.equal(record.via, 'hls');
  assert.equal(record.duration, 1248.5);
  assert.equal(record.bytes, 48_221_904);
  assert.equal(record.width, 1280);
});

await check('a playlist goes to the join, never the plain probe', async () => {
  hlsReply = joined;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' });
  await consider(playlistRow());
  await settle();

  assert.ok(offscreen.some((m) => m.type === 'hls'), 'the playlist was never joined');
  assert.ok(!offscreen.some((m) => m.type === 'probe'), 'a playlist must not be fetched as a file');
});

await check('a video rule matches a playlist despite its text MIME', async () => {
  // application/vnd.apple.mpegurl contains neither "video" nor an image type;
  // the rule is shown what the playlist stands for.
  hlsReply = joined;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' });
  await consider(playlistRow());
  await settle();
  assert.equal(downloads.length, 1);
});

await check('segments of a claimed stream are not saved one by one', async () => {
  hlsReply = joined;
  await configure({ name: 'Everything', kinds: [] });
  await consider(playlistRow());
  await settle();
  const afterPlaylist = downloads.length;

  // The page pulls its own segments while the join runs.
  for (let i = 0; i < 5; i += 1) {
    await consider({
      key: `s${i}`,
      tabId: 7,
      url: `https://cdn3.example.com/new/4601/9566/seg-${i}.ts`,
      kind: 'fetch',
      mimeType: 'video/mp2t',
      method: 'GET',
      status: 200,
      state: 'done',
      size: 391_000,
    });
  }
  await settle();
  assert.equal(downloads.length, afterPlaylist, 'segments were archived separately');
});

await check('the claim is said once, not once per segment', async () => {
  hlsReply = joined;
  await configure({ name: 'Everything', kinds: [] });
  await consider(playlistRow());
  await settle();
  const before = archiveState().log.filter((e) => e.rule === 'hls').length;
  for (let i = 0; i < 5; i += 1) {
    await consider({
      key: `s${i}`,
      tabId: 7,
      url: `https://cdn3.example.com/new/4601/9566/seg-${i}.ts`,
      kind: 'fetch',
      mimeType: 'video/mp2t',
      method: 'GET',
      status: 200,
      state: 'done',
      size: 391_000,
    });
  }
  await settle();
  const added = archiveState().log.filter((e) => e.rule === 'hls').length - before;
  assert.equal(added, 1, `expected one claim line, got ${added}`);
});

await check('a segment elsewhere on the host is still its own request', async () => {
  hlsReply = joined;
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' });
  await consider(playlistRow());
  await settle();
  probeReply = { ok: true, bytes: 391_000, mime: 'video/mp4', width: 1280, height: 720, blobUrl: 'blob:fake/other' };
  // A different stream's directory: nothing has claimed this one.
  await consider({
    key: 'o1',
    tabId: 7,
    url: 'https://cdn3.example.com/new/4601/OTHER/clip.mp4',
    kind: 'fetch',
    mimeType: 'video/mp4',
    method: 'GET',
    status: 200,
    state: 'done',
    size: 391_000,
  });
  await settle();
  assert.equal(downloads.length, 2, 'an unrelated video was swallowed by the claim');
});

await check('a failed join is reported, not saved', async () => {
  hlsReply = { ok: false, error: 'segment 4 of 312: HTTP 403' };
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' });
  await consider(playlistRow());
  await settle();

  assert.equal(downloads.length, 0);
  const failure = archiveState().log.filter((e) => e.action === 'failed').at(-1);
  assert.match(failure.detail, /segment 4 of 312/);
  assert.equal(failure.via, 'hls');
});

await check('a joined video under the floor is still rejected', async () => {
  hlsReply = { ...joined, width: 160, height: 90 };
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', minPixels: 200, folder: 'video' });
  await consider(playlistRow());
  await settle();
  assert.equal(downloads.length, 0, 'the rule was bypassed');
  assert.ok(offscreen.some((m) => m.type === 'release'), 'the joined blob was never released');
});

await check('a playlist no rule wants is left alone', async () => {
  hlsReply = joined;
  await configure({ name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' });
  await consider(playlistRow());
  await settle();
  assert.equal(offscreen.length, 0, 'nothing should have been fetched');
  assert.equal(downloads.length, 0);
});

await check('a live stream is saved, and said to be incomplete', async () => {
  hlsReply = { ...joined, live: true };
  await configure({ name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' });
  await consider(playlistRow());
  await settle();
  assert.equal(downloads.length, 1);
  const saved = archiveState().log.filter((e) => e.action === 'saved').at(-1);
  assert.match(saved.detail, /still being written/);
});

// ---- the blocklist --------------------------------------------------------
//
// Never-archive patterns, checked before any rule. The point is that a blocked
// URL costs nothing: it is not fetched, so a sprite CDN cannot generate
// hundreds of pointless requests on every page.

const blockedProbe = {
  ok: true,
  bytes: 90_000,
  mime: 'image/png',
  width: 800,
  height: 600,
  blobUrl: 'blob:fake/blocked',
};

await check('a blocked URL is not fetched, though the rule matches', async () => {
  probeReply = blockedProbe;
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { blocklist: ['*.gstatic.com'] },
  );
  await consider(entry({ url: 'https://fonts.gstatic.com/s/logo.png', mimeType: 'image/png' }));
  await settle();

  assert.equal(offscreen.length, 0, 'a blocked URL reached the network');
  assert.equal(downloads.length, 0);
});

await check('the block is said once per pattern and host', async () => {
  probeReply = blockedProbe;
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { blocklist: ['*.gstatic.com'] },
  );
  const before = archiveState().log.filter((e) => e.rule === 'blocklist').length;
  for (let i = 0; i < 6; i += 1) {
    await consider(entry({ key: `g${i}`, url: `https://fonts.gstatic.com/s/${i}.png` }));
  }
  await settle();
  const added = archiveState().log.filter((e) => e.rule === 'blocklist').length - before;
  assert.equal(added, 1, `expected one blocklist line, got ${added}`);
  const last = archiveState().log.at(-1);
  assert.match(last.detail, /blocked by \*\.gstatic\.com/);
});

await check('a second blocked host gets its own line', async () => {
  probeReply = blockedProbe;
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { blocklist: ['*.gstatic.com'] },
  );
  const before = archiveState().log.filter((e) => e.rule === 'blocklist').length;
  await consider(entry({ key: 'a', url: 'https://fonts.gstatic.com/a.png' }));
  await consider(entry({ key: 'b', url: 'https://maps.gstatic.com/b.png' }));
  await settle();
  const added = archiveState().log.filter((e) => e.rule === 'blocklist').length - before;
  assert.equal(added, 2, `expected two lines, got ${added}`);
});

await check('everything not blocked is archived as before', async () => {
  probeReply = { ok: true, bytes: 214_880, mime: 'image/jpeg', width: 1600, height: 1200, blobUrl: 'blob:fake/ok' };
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { blocklist: ['*.gstatic.com'] },
  );
  await consider(entry());
  await settle();
  assert.equal(downloads.length, 1, 'the blocklist swallowed an unrelated image');
});

await check('the blocklist also stops a video saved on start', async () => {
  probeReply = videoReply;
  await configure(
    { name: 'Video', kinds: ['media'], mimeContains: 'video' },
    { eagerMedia: true, blocklist: ['*/preview/*'] },
  );
  await considerStart(started({ url: 'https://birds.test/preview/feeder-cam.mp4' }));
  await settle();
  assert.equal(offscreen.length, 0, 'an eager fetch ignored the blocklist');
  assert.equal(downloads.length, 0);
});

await check('the blocklist also stops an HLS playlist', async () => {
  hlsReply = joined;
  await configure(
    { name: 'Video', kinds: ['media'], mimeContains: 'video', folder: 'video' },
    { blocklist: ['*.example.com'] },
  );
  await consider(playlistRow());
  await settle();
  assert.equal(offscreen.length, 0, 'a blocked playlist was joined');
  assert.equal(downloads.length, 0);
});

await check('an empty blocklist changes nothing', async () => {
  probeReply = { ok: true, bytes: 214_880, mime: 'image/jpeg', width: 1600, height: 1200, blobUrl: 'blob:fake/none' };
  await configure(
    { name: 'Images', kinds: ['img'], minPixels: 200, folder: 'images' },
    { blocklist: [] },
  );
  await consider(entry());
  await settle();
  assert.equal(downloads.length, 1);
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
