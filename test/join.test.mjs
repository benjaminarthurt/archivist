// The join itself: the offscreen document's HLS handler, against a faked
// network.
//
// The parser has its own suite; this covers the part that could be silently
// wrong — segments concatenated out of order, an init segment left off, a
// decryption that produces plausible rubbish. A corrupt video file is a worse
// outcome than a refusal, so this is the suite that earns its keep.
//
// offscreen.js exports nothing: it is a message handler. So the chrome stub
// captures the listener it registers and the tests call that.

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

// ---- the fake network -----------------------------------------------------

/** served path -> { body: Uint8Array | string, status } */
const served = new Map();
const asked = [];

function serve(url, body, status = 200) {
  served.set(url, { body, status });
}

globalThis.fetch = async (url) => {
  asked.push(String(url));
  const found = served.get(String(url));
  if (!found) return { ok: false, status: 404 };
  const bytes =
    typeof found.body === 'string' ? new TextEncoder().encode(found.body) : found.body;
  return {
    ok: found.status >= 200 && found.status < 300,
    status: found.status,
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
};

// ---- the offscreen document's surroundings -------------------------------

let captured = null;
URL.createObjectURL = (blob) => {
  captured = blob;
  return 'blob:test/joined';
};
URL.revokeObjectURL = () => {};

let listener = null;
globalThis.chrome = {
  runtime: {
    onMessage: {
      addListener: (fn) => {
        listener = fn;
      },
    },
    sendMessage: async () => {},
  },
};

await import('../offscreen/offscreen.js');
assert.ok(listener, 'the offscreen document registered no message listener');

function ask(message) {
  return new Promise((resolve) => {
    const handled = listener({ target: 'offscreen', ...message }, null, resolve);
    if (handled !== true) resolve({ ok: false, error: 'the listener did not take it' });
  });
}

/** The joined bytes, read back out of the blob the handler built. */
async function joinedBytes() {
  assert.ok(captured, 'no blob was created');
  return new Uint8Array(await captured.arrayBuffer());
}

let passed = 0;
const fails = [];
async function check(name, fn) {
  served.clear();
  asked.length = 0;
  captured = null;
  try {
    await fn();
    passed += 1;
  } catch (error) {
    fails.push(`${name}: ${error.message}`);
  }
}

const BASE = 'https://cdn3.example.com/v/9566.m3u8';
const bytes = (...values) => new Uint8Array(values);

// ---------------------------------------------------------------- the tests

await check('segments are joined in playlist order', async () => {
  serve(
    BASE,
    `#EXTM3U
#EXTINF:4.000,
seg-0.ts
#EXTINF:4.000,
seg-1.ts
#EXTINF:4.000,
seg-2.ts
#EXT-X-ENDLIST
`,
  );
  // Distinct bytes per segment, so a wrong order cannot pass.
  serve('https://cdn3.example.com/v/seg-0.ts', bytes(0xaa, 0xaa));
  serve('https://cdn3.example.com/v/seg-1.ts', bytes(0xbb, 0xbb));
  serve('https://cdn3.example.com/v/seg-2.ts', bytes(0xcc, 0xcc));

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.segments, 3);
  assert.equal(result.bytes, 6);
  assert.equal(result.mime, 'video/mp2t');
  assert.equal(result.ext, 'ts');
  assert.equal(result.duration, 12);
  assert.deepEqual([...(await joinedBytes())], [0xaa, 0xaa, 0xbb, 0xbb, 0xcc, 0xcc]);
});

await check('order holds when later segments arrive first', async () => {
  // Six workers run at once, so completion order is not request order. Serve
  // the first segment slowly and it must still come out first.
  serve(
    BASE,
    `#EXTM3U
#EXTINF:1,
slow.ts
#EXTINF:1,
fast.ts
#EXT-X-ENDLIST
`,
  );
  serve('https://cdn3.example.com/v/fast.ts', bytes(0x22));
  served.set('https://cdn3.example.com/v/slow.ts', { status: 200, body: bytes(0x11) });
  const plain = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('slow.ts')) await new Promise((r) => setTimeout(r, 40));
    return plain(url);
  };
  try {
    const result = await ask({ type: 'hls', url: BASE });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual([...(await joinedBytes())], [0x11, 0x22]);
  } finally {
    globalThis.fetch = plain;
  }
});

await check('an fMP4 init segment goes in front, once', async () => {
  serve(
    BASE,
    `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.000,
seg-0.m4s
#EXTINF:4.000,
seg-1.m4s
#EXT-X-ENDLIST
`,
  );
  serve('https://cdn3.example.com/v/init.mp4', bytes(0x01, 0x02));
  serve('https://cdn3.example.com/v/seg-0.m4s', bytes(0x10));
  serve('https://cdn3.example.com/v/seg-1.m4s', bytes(0x11));

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.mime, 'video/mp4');
  assert.equal(result.ext, 'mp4');
  assert.deepEqual([...(await joinedBytes())], [0x01, 0x02, 0x10, 0x11]);
});

await check('a master playlist is followed to its largest variant', async () => {
  serve(
    BASE,
    `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
high.m3u8
`,
  );
  serve(
    'https://cdn3.example.com/v/high.m3u8',
    '#EXTM3U\n#EXTINF:4.000,\nbig.ts\n#EXT-X-ENDLIST\n',
  );
  serve(
    'https://cdn3.example.com/v/low.m3u8',
    '#EXTM3U\n#EXTINF:4.000,\nsmall.ts\n#EXT-X-ENDLIST\n',
  );
  serve('https://cdn3.example.com/v/big.ts', bytes(0x99));
  serve('https://cdn3.example.com/v/small.ts', bytes(0x11));

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([...(await joinedBytes())], [0x99], 'the smaller variant was taken');
  // The resolution comes off the master, which knows it without decoding.
  assert.equal(result.width, 1280);
  assert.equal(result.height, 720);
  assert.ok(!asked.includes('https://cdn3.example.com/v/small.ts'), 'both variants were fetched');
});

await check('AES-128 segments are decrypted', async () => {
  const keyBytes = new Uint8Array(16).fill(7);
  const iv = new Uint8Array(16);
  iv[15] = 0; // first segment, sequence 0, no IV attribute
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
    'encrypt',
  ]);
  const clear = bytes(0x47, 0x40, 0x11, 0x10, 0x00, 0xb0);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, clear),
  );

  serve(BASE, `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:4.000,
seg-0.ts
#EXT-X-ENDLIST
`);
  serve('https://cdn3.example.com/v/key.bin', keyBytes);
  serve('https://cdn3.example.com/v/seg-0.ts', cipher);

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([...(await joinedBytes())], [...clear], 'the plaintext did not come back');
  // Padding means the cipher is longer than the clear bytes; the saved file
  // must be the clear length, or the video has rubbish on the end.
  assert.equal(result.bytes, clear.length);
});

await check('the key is fetched once for a whole playlist', async () => {
  const keyBytes = new Uint8Array(16).fill(3);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
    'encrypt',
  ]);
  const lines = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"'];
  for (let i = 0; i < 4; i += 1) {
    const iv = new Uint8Array(16);
    iv[15] = i;
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, bytes(0x40 + i)),
    );
    serve(`https://cdn3.example.com/v/seg-${i}.ts`, cipher);
    lines.push('#EXTINF:4.000,', `seg-${i}.ts`);
  }
  lines.push('#EXT-X-ENDLIST', '');
  serve(BASE, lines.join('\n'));
  serve('https://cdn3.example.com/v/key.bin', keyBytes);

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  // Each segment's IV is its sequence number, so a shared IV would corrupt all
  // but the first.
  assert.deepEqual([...(await joinedBytes())], [0x40, 0x41, 0x42, 0x43]);
  const keyFetches = asked.filter((url) => url.endsWith('key.bin')).length;
  assert.equal(keyFetches, 1, `the key was fetched ${keyFetches} times`);
});

await check('SAMPLE-AES is refused rather than joined into rubbish', async () => {
  serve(BASE, `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"
#EXTINF:4.000,
seg-0.ts
#EXT-X-ENDLIST
`);
  serve('https://cdn3.example.com/v/seg-0.ts', bytes(0x00));
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /SAMPLE-AES/);
});

await check('one missing segment fails the job, with no file written', async () => {
  serve(BASE, `#EXTM3U
#EXTINF:4.000,
seg-0.ts
#EXTINF:4.000,
seg-1.ts
#EXTINF:4.000,
seg-2.ts
#EXT-X-ENDLIST
`);
  serve('https://cdn3.example.com/v/seg-0.ts', bytes(0xaa));
  serve('https://cdn3.example.com/v/seg-2.ts', bytes(0xcc));
  // seg-1 is simply absent: a video with a hole in it is not worth saving.
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /segment 2 of 3/);
  assert.equal(captured, null, 'a blob was built for an incomplete video');
});

await check('a playlist that is not one is refused', async () => {
  serve(BASE, '<!doctype html><title>Sign in</title>');
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /not an HLS playlist/);
});

await check('an empty playlist is refused', async () => {
  serve(BASE, '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ENDLIST\n');
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /no segments/);
});

await check('a playlist that cannot be fetched is refused', async () => {
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /404/);
});

await check('a live playlist is joined, and says it is still being written', async () => {
  serve(BASE, '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:40\n#EXTINF:4.000,\nseg-40.ts\n');
  serve('https://cdn3.example.com/v/seg-40.ts', bytes(0x01));
  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.live, true);
});

await check('a playlist past the segment ceiling is refused before fetching', async () => {
  const lines = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:0'];
  for (let i = 0; i <= 20000; i += 1) lines.push('#EXTINF:4.000,', `seg-${i}.ts`);
  lines.push('#EXT-X-ENDLIST', '');
  serve(BASE, lines.join('\n'));

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, false);
  assert.match(result.error, /20001 segments is past the 20000 ceiling/);
  // The count is checked before any segment is asked for, so a refusal is free.
  assert.deepEqual(asked, [BASE], `fetched ${asked.length} URLs for a refused playlist`);
});

await check('a long playlist inside the ceiling is accepted', async () => {
  // 5000 segments: past the old 4000 ceiling, well inside the new one.
  const lines = ['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:0'];
  for (let i = 0; i < 5000; i += 1) {
    lines.push('#EXTINF:4.000,', `seg-${i}.ts`);
    serve(`https://cdn3.example.com/v/seg-${i}.ts`, bytes(i & 0xff));
  }
  lines.push('#EXT-X-ENDLIST', '');
  serve(BASE, lines.join('\n'));

  const result = await ask({ type: 'hls', url: BASE });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.segments, 5000);
  assert.equal(result.bytes, 5000);
  assert.equal(result.duration, 20000);
  // Order still holds across five thousand of them.
  const joined = await joinedBytes();
  assert.equal(joined[0], 0);
  assert.equal(joined[255], 255);
  assert.equal(joined[256], 0, 'the byte pattern repeats every 256 segments');
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
