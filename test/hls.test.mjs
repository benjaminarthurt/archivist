// The HLS playlist parser.
//
// A playlist is the one place the archiver reads a format rather than just
// moving bytes, so it gets its own suite. Everything here is pure text work:
// no browser, no network.

import assert from 'node:assert/strict';
import {
  containerFor,
  isPlaylist,
  ivFor,
  looksLikePlaylist,
  parseAttributes,
  parsePlaylist,
  pickVariant,
  resolveUrl,
} from '../src/hls.js';

let passed = 0;
const fails = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    fails.push(`${name}: ${error.message}`);
  }
}

const BASE = 'https://cdn3.example.com/new/4601/9566/9566.m3u8';

// ---- recognising one ------------------------------------------------------

check('a playlist is recognised by its MIME', () => {
  assert.equal(isPlaylist({ mimeType: 'application/vnd.apple.mpegurl', url: 'https://x.test/a' }), true);
  assert.equal(isPlaylist({ mimeType: 'application/x-mpegURL', url: 'https://x.test/a' }), true);
  assert.equal(isPlaylist({ mimeType: 'APPLICATION/VND.APPLE.MPEGURL; charset=utf-8' }), true);
});

check('a playlist is recognised by its extension when the MIME is wrong', () => {
  // Servers send these as text/plain often enough to matter.
  assert.equal(isPlaylist({ mimeType: 'text/plain', url: 'https://x.test/v/index.m3u8' }), true);
  assert.equal(isPlaylist({ mimeType: '', url: 'https://x.test/v/index.m3u8?token=abc' }), true);
});

check('ordinary media is not a playlist', () => {
  assert.equal(isPlaylist({ mimeType: 'video/mp4', url: 'https://x.test/v/a.mp4' }), false);
  assert.equal(isPlaylist({ mimeType: 'video/mp2t', url: 'https://x.test/v/seg-1.ts' }), false);
  assert.equal(isPlaylist({}), false);
  assert.equal(isPlaylist(undefined), false);
});

check('the text itself has to look like one', () => {
  assert.equal(looksLikePlaylist('#EXTM3U\n#EXT-X-VERSION:3'), true);
  assert.equal(looksLikePlaylist('\n  #EXTM3U'), true);
  assert.equal(looksLikePlaylist('<!doctype html>'), false);
  assert.equal(looksLikePlaylist(''), false);
});

// ---- master playlists -----------------------------------------------------

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720
720-low/index.m3u8
`;

check('a master playlist yields its variants', () => {
  const parsed = parsePlaylist(MASTER, BASE);
  assert.equal(parsed.kind, 'master');
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.variants[0].url, 'https://cdn3.example.com/new/4601/9566/360/index.m3u8');
  assert.equal(parsed.variants[0].width, 640);
  assert.equal(parsed.variants[0].height, 360);
  assert.equal(parsed.variants[1].bandwidth, 2400000);
});

check('the largest variant is chosen, bitrate breaking a tie', () => {
  const { variants } = parsePlaylist(MASTER, BASE);
  const best = pickVariant(variants);
  assert.equal(best.height, 720);
  assert.equal(best.bandwidth, 2400000, 'of two 720s, the fatter one');
});

check('a comma inside quotes does not split an attribute list', () => {
  const attrs = parseAttributes('BANDWIDTH=800000,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360');
  assert.equal(attrs.CODECS, 'avc1.4d401e,mp4a.40.2');
  assert.equal(attrs.RESOLUTION, '640x360');
});

check('picking from nothing is not a crash', () => {
  assert.equal(pickVariant([]), undefined);
  assert.equal(pickVariant(undefined), undefined);
});

// ---- media playlists ------------------------------------------------------

const MEDIA = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:4.000,
seg-0.ts
#EXTINF:4.000,
seg-1.ts
#EXTINF:2.500,
https://other.example.net/seg-2.ts
#EXT-X-ENDLIST
`;

check('a media playlist yields its segments in order', () => {
  const parsed = parsePlaylist(MEDIA, BASE);
  assert.equal(parsed.kind, 'media');
  assert.equal(parsed.segments.length, 3);
  assert.equal(parsed.segments[0].url, 'https://cdn3.example.com/new/4601/9566/seg-0.ts');
  assert.equal(parsed.segments[0].duration, 4);
  // An absolute URI in the playlist is used as given.
  assert.equal(parsed.segments[2].url, 'https://other.example.net/seg-2.ts');
});

check('the durations add up to the length of the video', () => {
  assert.equal(parsePlaylist(MEDIA, BASE).duration, 10.5);
});

check('#EXT-X-ENDLIST means the stream is complete', () => {
  assert.equal(parsePlaylist(MEDIA, BASE).live, false);
  const live = MEDIA.replace('#EXT-X-ENDLIST\n', '');
  assert.equal(parsePlaylist(live, BASE).live, true);
});

check('segments carry their sequence number', () => {
  const shifted = MEDIA.replace('#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-MEDIA-SEQUENCE:97');
  const parsed = parsePlaylist(shifted, BASE);
  assert.equal(parsed.segments[0].sequence, 97);
  assert.equal(parsed.segments[2].sequence, 99);
});

check('a playlist with no segments says so rather than inventing one', () => {
  const parsed = parsePlaylist('#EXTM3U\n#EXT-X-VERSION:3\n', BASE);
  assert.equal(parsed.kind, 'media');
  assert.deepEqual(parsed.segments, []);
});

check('comments and unknown tags are ignored, not taken for URIs', () => {
  const odd = `#EXTM3U
#EXT-X-SOMETHING-NEW:whatever
#EXT-X-PROGRAM-DATE-TIME:2026-12-07T14:32:30Z
#EXTINF:4.000,
seg-0.ts
`;
  assert.deepEqual(
    parsePlaylist(odd, BASE).segments.map((s) => s.url),
    ['https://cdn3.example.com/new/4601/9566/seg-0.ts'],
  );
});

// ---- fMP4 -----------------------------------------------------------------

const FMP4 = `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.000,
seg-0.m4s
#EXT-X-ENDLIST
`;

check('an init segment is picked up from #EXT-X-MAP', () => {
  const parsed = parsePlaylist(FMP4, BASE);
  assert.equal(parsed.initUrl, 'https://cdn3.example.com/new/4601/9566/init.mp4');
});

check('the container follows the segments', () => {
  assert.deepEqual(containerFor(parsePlaylist(FMP4, BASE)), { mime: 'video/mp4', ext: 'mp4' });
  assert.deepEqual(containerFor(parsePlaylist(MEDIA, BASE)), { mime: 'video/mp2t', ext: 'ts' });
  assert.deepEqual(containerFor({ segments: [{ url: 'https://x.test/a.aac' }] }), {
    mime: 'audio/aac',
    ext: 'aac',
  });
  // Nothing to go on: MPEG-TS is the safe assumption for HLS.
  assert.deepEqual(containerFor({}), { mime: 'video/mp2t', ext: 'ts' });
});

// ---- encryption -----------------------------------------------------------

const ENCRYPTED = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0123456789abcdef0123456789abcdef
#EXTINF:4.000,
seg-0.ts
#EXT-X-ENDLIST
`;

check('an AES-128 key is read, URI resolved', () => {
  const parsed = parsePlaylist(ENCRYPTED, BASE);
  assert.equal(parsed.encryption.method, 'AES-128');
  assert.equal(parsed.encryption.uri, 'https://cdn3.example.com/new/4601/9566/key.bin');
  assert.equal(parsed.segments[0].encryption.method, 'AES-128');
});

check('METHOD=NONE turns encryption back off', () => {
  const mixed = ENCRYPTED.replace('#EXTINF:4.000,\nseg-0.ts', '#EXT-X-KEY:METHOD=NONE\n#EXTINF:4.000,\nseg-0.ts');
  assert.equal(parsePlaylist(mixed, BASE).segments[0].encryption, null);
});

check('a written IV is used as given', () => {
  const iv = ivFor({ iv: '0x0123456789abcdef0123456789abcdef' }, 0);
  assert.equal(iv.length, 16);
  assert.equal(iv[0], 0x01);
  assert.equal(iv[15], 0xef);
});

check('with no IV, the sequence number becomes one', () => {
  // RFC 8216 5.2: the sequence number, big-endian, in a 16-byte block.
  assert.deepEqual([...ivFor({}, 0)], new Array(16).fill(0));
  const one = ivFor({}, 1);
  assert.equal(one[15], 1);
  const big = ivFor({}, 258);
  assert.equal(big[15], 2);
  assert.equal(big[14], 1);
});

check('a short IV is padded, a long one truncated to 16 bytes', () => {
  assert.equal(ivFor({ iv: '0xff' }, 0).length, 16);
  assert.equal(ivFor({ iv: '0xff' }, 0)[15], 0xff);
  assert.equal(ivFor({ iv: `0x${'ab'.repeat(20)}` }, 0).length, 16);
});

// ---- URL resolution -------------------------------------------------------

check('relative references resolve against the playlist', () => {
  assert.equal(resolveUrl('seg-0.ts', BASE), 'https://cdn3.example.com/new/4601/9566/seg-0.ts');
  assert.equal(resolveUrl('../up.ts', BASE), 'https://cdn3.example.com/new/4601/up.ts');
  assert.equal(resolveUrl('/root.ts', BASE), 'https://cdn3.example.com/root.ts');
  assert.equal(resolveUrl('https://z.test/abs.ts', BASE), 'https://z.test/abs.ts');
});

check('an unresolvable reference comes back as itself', () => {
  assert.equal(resolveUrl('seg.ts', undefined), 'seg.ts');
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
