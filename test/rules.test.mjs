import assert from 'node:assert/strict';
import { buildManifest, groupByHost, matchRecord, trimHistory } from '../src/history.js';
import { isStreamedMedia, totalFromContentRange } from '../src/media.js';
import { fileUrlFor, filenameFor, manifestPathFor } from '../src/naming.js';
import { base64Bytes } from '../src/deep.js';
import {
  PRESETS,
  describeRule,
  needsProbe,
  newRule,
  rejectOnMedia,
  rejectOnMetadata,
} from '../src/rules.js';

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

const images = newRule(PRESETS[0].rule);
const audio = newRule(PRESETS[1].rule);
const video = newRule(PRESETS[2].rule);

const entry = (patch) => ({
  url: 'https://birds.example.org/photos/finch.jpg',
  kind: 'img',
  mimeType: 'image/jpeg',
  size: 240000,
  ...patch,
});

// ---- metadata phase -------------------------------------------------------

check('image rule accepts an image', () => {
  assert.equal(rejectOnMetadata(images, entry()), null);
});

check('image rule rejects a script', () => {
  assert.equal(rejectOnMetadata(images, entry({ kind: 'js', mimeType: 'text/javascript' })), 'kind');
});

check('disabled rule never matches', () => {
  assert.equal(rejectOnMetadata({ ...images, enabled: false }, entry()), 'rule off');
});

check('audio rule matches by mime, not kind', () => {
  const mp3 = entry({ url: 'https://birds.example.org/calls/thrush.mp3', kind: 'media', mimeType: 'audio/mpeg' });
  assert.equal(rejectOnMetadata(audio, mp3), null);
});

check('audio rule rejects a video of the same kind', () => {
  const mp4 = entry({ kind: 'media', mimeType: 'video/mp4' });
  assert.equal(rejectOnMetadata(audio, mp4), 'mime');
});

check('urlContains filters', () => {
  const rule = newRule({ urlContains: '/photos/' });
  assert.equal(rejectOnMetadata(rule, entry()), null);
  assert.equal(rejectOnMetadata(rule, entry({ url: 'https://birds.example.org/icons/pin.png' })), 'url');
});

check('urlExcludes filters', () => {
  const rule = newRule({ urlExcludes: 'thumb' });
  assert.equal(rejectOnMetadata(rule, entry({ url: 'https://x.test/a/thumb-1.jpg' })), 'excluded');
});

check('unknown Content-Length is not rejected early', () => {
  const rule = newRule({ minBytes: 100000 });
  assert.equal(rejectOnMetadata(rule, entry({ size: undefined, transferSize: undefined })), null);
});

check('known Content-Length below the floor is rejected', () => {
  const rule = newRule({ minBytes: 100000 });
  assert.equal(rejectOnMetadata(rule, entry({ size: 900 })), 'too small');
});

check('transferSize wins over declared size', () => {
  const rule = newRule({ minBytes: 5000 });
  assert.equal(rejectOnMetadata(rule, entry({ size: 90000, transferSize: 100 })), 'too small');
});

// ---- media phase ----------------------------------------------------------

check('needsProbe only when dimensions or duration matter', () => {
  assert.equal(needsProbe(images), true);
  assert.equal(needsProbe(audio), false);
  assert.equal(needsProbe(newRule({ minSeconds: 5 })), true);
  assert.equal(needsProbe(newRule({ minBytes: 10 })), false);
});

check('largest dimension decides, so 300x150 passes >=200', () => {
  assert.equal(rejectOnMedia(images, { bytes: 50000, width: 300, height: 150 }), null);
});

check('24x24 icon is rejected', () => {
  assert.equal(rejectOnMedia(images, { bytes: 820, width: 24, height: 24 }), 'too small on screen');
});

check('undecodable file is rejected rather than saved blind', () => {
  assert.equal(rejectOnMedia(images, { bytes: 50000 }), 'no dimensions');
});

check('duration floor works and missing duration is rejected', () => {
  const rule = newRule({ minSeconds: 10 });
  assert.equal(rejectOnMedia(rule, { bytes: 1, duration: 37.4 }), null);
  assert.equal(rejectOnMedia(rule, { bytes: 1, duration: 3 }), 'too short');
  assert.equal(rejectOnMedia(rule, { bytes: 1 }), 'no duration');
});

check('real byte count re-checks minBytes', () => {
  const rule = newRule({ minBytes: 2048 });
  assert.equal(rejectOnMedia(rule, { bytes: 1000 }), 'too small');
  assert.equal(rejectOnMedia(rule, { bytes: 4000 }), null);
});

check('video preset wants both dimensions and the video mime', () => {
  assert.equal(needsProbe(video), true);
  assert.equal(rejectOnMetadata(video, entry({ kind: 'media', mimeType: 'video/mp4' })), null);
  assert.equal(rejectOnMedia(video, { bytes: 9e6, width: 1280, height: 720, duration: 44 }), null);
});

// ---- descriptions ---------------------------------------------------------

check('describeRule summarises', () => {
  assert.equal(describeRule(images), 'img · ≥ 200px');
  assert.equal(describeRule(audio), 'media, fetch, other · mime ~ audio');
  assert.equal(describeRule(newRule({ kinds: [] })), 'any type');
});

// ---- filenames ------------------------------------------------------------

check('basic path is preserved under base/host', () => {
  assert.equal(
    filenameFor('https://birds.example.org/photos/finch.jpg', { base: 'archivist', folder: 'images' }),
    'archivist/birds.example.org/images/photos/finch.jpg',
  );
});

check('extension comes from the mime when the URL lacks one', () => {
  assert.equal(
    filenameFor('https://birds.example.org/calls/thrush', { mime: 'audio/mpeg' }),
    'archivist/birds.example.org/calls/thrush.mp3',
  );
});

check('an existing extension is left alone', () => {
  assert.equal(
    filenameFor('https://x.test/a/b.webp', { mime: 'image/webp' }),
    'archivist/x.test/a/b.webp',
  );
});

check('query strings separate variants without colliding', () => {
  const a = filenameFor('https://x.test/img.jpg?w=200');
  const b = filenameFor('https://x.test/img.jpg?w=800');
  assert.notEqual(a, b);
  assert.match(a, /^archivist\/x\.test\/img~[a-z0-9]+\.jpg$/);
});

check('no query means no digest', () => {
  assert.equal(filenameFor('https://x.test/img.jpg'), 'archivist/x.test/img.jpg');
});

check('directory traversal cannot escape', () => {
  const name = filenameFor('https://x.test/../../etc/passwd', { base: '../../..', folder: '../x' });
  assert.ok(!name.includes('..'), name);
  assert.ok(!name.startsWith('/'), name);
});

check('windows-illegal characters are scrubbed', () => {
  const name = filenameFor('https://x.test/a%3Ab%7Cc%2Ad.png');
  assert.ok(!/[<>:"\\|?*]/.test(name.replace(/^[^/]*/, '')), name);
});

check('a bare root URL still gets a filename', () => {
  assert.equal(filenameFor('https://x.test/', { mime: 'text/html' }), 'archivist/x.test/index.html');
});

check('long segments are capped', () => {
  const long = 'a'.repeat(300);
  const name = filenameFor(`https://x.test/${long}.jpg`);
  for (const part of name.split('/')) assert.ok(part.length <= 80, `${part.length}`);
});

// ---- base64 sizing --------------------------------------------------------
// The archiver decides whether a deep-capture body is small enough to relay
// from this number, so the padding has to be right.

check('base64Bytes counts padding correctly', () => {
  assert.equal(base64Bytes(''), 0);
  assert.equal(base64Bytes('QQ=='), 1); // "A"
  assert.equal(base64Bytes('QUI='), 2); // "AB"
  assert.equal(base64Bytes('QUJD'), 3); // "ABC"
});

check('base64Bytes matches real encodings', () => {
  for (const length of [1, 2, 3, 7, 64, 1000]) {
    const bytes = Buffer.alloc(length, 7);
    assert.equal(base64Bytes(bytes.toString('base64')), length, `length ${length}`);
  }
});

// ---- saved-file history ---------------------------------------------------

const rec = (id, patch) => ({
  id,
  at: 1000 + id,
  url: `https://birds.example.org/photos/${id}.jpg`,
  host: 'birds.example.org',
  path: `archivist/birds.example.org/images/${id}.jpg`,
  rule: 'Images ≥ 200px',
  bytes: 1000,
  thumb: 'data:image/jpeg;base64,AAAA',
  ...patch,
});

check('trimHistory caps the list, keeping the newest', () => {
  const records = Array.from({ length: 12 }, (_, i) => rec(i));
  const kept = trimHistory(records, { maxRecords: 5, maxThumbs: 5 });
  assert.equal(kept.length, 5);
  assert.deepEqual(kept.map((r) => r.id), [7, 8, 9, 10, 11]);
});

check('trimHistory drops thumbnails outside the preview window', () => {
  const records = Array.from({ length: 6 }, (_, i) => rec(i));
  const kept = trimHistory(records, { maxRecords: 6, maxThumbs: 2 });
  assert.deepEqual(kept.map((r) => 'thumb' in r), [false, false, false, false, true, true]);
  // the rest of each row survives — only the picture goes
  assert.equal(kept[0].path, records[0].path);
  assert.equal(kept[0].bytes, 1000);
});

check('trimHistory leaves a short list alone', () => {
  const records = [rec(1), rec(2)];
  assert.deepEqual(trimHistory(records, { maxRecords: 10, maxThumbs: 10 }), records);
});

check('groupByHost orders hosts and rows newest first', () => {
  const records = [
    rec(1, { host: 'a.test', at: 100 }),
    rec(2, { host: 'b.test', at: 200 }),
    rec(3, { host: 'a.test', at: 300 }),
  ];
  const groups = groupByHost(records);
  assert.deepEqual(groups.map((g) => g.host), ['a.test', 'b.test']);
  assert.deepEqual(groups[0].items.map((r) => r.id), [3, 1]);
  assert.equal(groups[0].bytes, 2000);
});

check('matchRecord searches path, url, rule and host', () => {
  const record = rec(1);
  assert.equal(matchRecord(record, ''), true);
  assert.equal(matchRecord(record, 'BIRDS'), true);
  assert.equal(matchRecord(record, 'images'), true);
  assert.equal(matchRecord(record, '200px'), true);
  assert.equal(matchRecord(record, 'thrush'), false);
});

check('matchRecord survives a row with missing fields', () => {
  assert.equal(matchRecord({ id: 1 }, 'anything'), false);
  assert.equal(matchRecord({ id: 1 }, ''), true);
});

// ---- manifest -------------------------------------------------------------

const PREFIX = 'archivist/birds.example.org';

check('manifest paths sit beside the host folder', () => {
  assert.equal(
    manifestPathFor('archivist', 'birds.example.org'),
    'archivist/birds.example.org/archivist-manifest.json',
  );
});

check('a Windows path becomes a file URL the panel can preview', () => {
  assert.equal(
    fileUrlFor('C:\\Users\\me\\Downloads\\archivist\\birds\\finch.jpg'),
    'file:///C:/Users/me/Downloads/archivist/birds/finch.jpg',
  );
});

check('a POSIX path keeps its single leading slash', () => {
  assert.equal(fileUrlFor('/home/me/Downloads/a.mp3'), 'file:///home/me/Downloads/a.mp3');
});

check('spaces, hashes and question marks in a filename survive', () => {
  const url = fileUrlFor('C:/d/song thrush #2?.mp3');
  assert.equal(url, 'file:///C:/d/song%20thrush%20%232%3F.mp3');
  // The fragment and query must not start, or the media element truncates it.
  assert.ok(!url.includes('#'), url);
  assert.ok(!url.includes('?'), url);
});

check('an empty path gives no URL at all', () => {
  assert.equal(fileUrlFor(''), '');
  assert.equal(fileUrlFor(undefined), '');
});

check('a typed folder cannot send the manifest elsewhere', () => {
  const name = manifestPathFor('../../..', 'birds.example.org');
  assert.ok(!name.includes('..'), name);
  assert.ok(!name.startsWith('/'), name);
});

check('manifest entries are relative to the manifest', () => {
  const manifest = buildManifest({
    host: 'birds.example.org',
    prefix: PREFIX,
    records: [rec(1, { path: `${PREFIX}/images/photos/wren.jpg`, bytes: 400 })],
    at: 0,
  });
  assert.equal(manifest.files[0].file, 'images/photos/wren.jpg');
  assert.equal(manifest.files[0].path, undefined);
  assert.equal(manifest.archivist.folder, PREFIX);
  assert.equal(manifest.archivist.files, 1);
  assert.equal(manifest.archivist.bytes, 400);
});

check('a file saved under an older destination keeps its full path', () => {
  const manifest = buildManifest({
    host: 'birds.example.org',
    prefix: PREFIX,
    records: [rec(1, { path: 'old-folder/birds.example.org/images/wren.jpg' })],
    at: 0,
  });
  assert.equal(manifest.files[0].file, undefined);
  assert.equal(manifest.files[0].path, 'old-folder/birds.example.org/images/wren.jpg');
});

check('manifest lists oldest first and carries the measurements', () => {
  const manifest = buildManifest({
    host: 'birds.example.org',
    prefix: PREFIX,
    records: [
      rec(2, { at: 2000, path: `${PREFIX}/b.jpg`, width: 800, height: 600 }),
      rec(1, { at: 1000, path: `${PREFIX}/a.mp3`, mime: 'audio/mpeg', duration: 37.437, width: 0, height: 0 }),
    ],
    at: 0,
  });
  assert.deepEqual(manifest.files.map((f) => f.file), ['a.mp3', 'b.jpg']);
  assert.equal(manifest.files[0].seconds, 37.44);
  assert.equal(manifest.files[0].width, undefined);
  assert.equal(manifest.files[1].width, 800);
  assert.equal(manifest.files[1].height, 600);
});

check('manifest flags salvaged and unfinished files, and stays quiet otherwise', () => {
  const manifest = buildManifest({
    host: 'birds.example.org',
    prefix: PREFIX,
    records: [
      rec(1, { at: 1, path: `${PREFIX}/a.jpg`, via: 'fetch', state: 'complete' }),
      rec(2, { at: 2, path: `${PREFIX}/b.jpg`, via: 'deep', state: 'interrupted' }),
    ],
    at: 0,
  });
  assert.equal(manifest.files[0].via, undefined);
  assert.equal(manifest.files[0].state, undefined);
  assert.equal(manifest.files[1].via, 'deep');
  assert.equal(manifest.files[1].state, 'interrupted');
});

check('an interrupted download is listed but not counted as kept', () => {
  const manifest = buildManifest({
    host: 'birds.example.org',
    prefix: PREFIX,
    records: [
      rec(1, { at: 1, path: `${PREFIX}/a.jpg`, bytes: 100 }),
      rec(2, { at: 2, path: `${PREFIX}/b.mp4`, bytes: 900, state: 'interrupted', error: 'FILE_NO_SPACE' }),
    ],
    at: 0,
  });
  assert.equal(manifest.files.length, 2);
  assert.equal(manifest.archivist.files, 1);
  assert.equal(manifest.archivist.bytes, 100);
  assert.equal(manifest.archivist.interrupted, 1);
  assert.equal(manifest.files[1].error, 'FILE_NO_SPACE');
});

check('a row still marked saving counts as kept', () => {
  const manifest = buildManifest({
    host: 'x.test',
    prefix: 'archivist/x.test',
    records: [rec(1, { path: 'archivist/x.test/a.jpg', bytes: 100, state: 'saving' })],
    at: 0,
  });
  assert.equal(manifest.archivist.files, 1);
  assert.equal(manifest.archivist.interrupted, undefined);
  assert.equal(manifest.files[0].state, undefined);
});

check('manifest is JSON-serialisable and self-describing', () => {
  const manifest = buildManifest({ host: 'x.test', prefix: 'archivist/x.test', records: [rec(1)], at: 0 });
  const round = JSON.parse(JSON.stringify(manifest));
  assert.equal(round.archivist.manifestVersion, 1);
  assert.match(round.archivist.note, /Archivist/);
  assert.equal(round.archivist.writtenAt, '1970-01-01T00:00:00.000Z');
});

// ---- streamed media -------------------------------------------------------

check('Content-Range gives the size of the whole file', () => {
  assert.equal(totalFromContentRange('bytes 0-1023/51234'), 51234);
  assert.equal(totalFromContentRange('bytes 2000000-2999999/18442111'), 18442111);
});

check('an unknown or absent total is left unknown', () => {
  assert.equal(totalFromContentRange('bytes 0-1023/*'), undefined);
  assert.equal(totalFromContentRange(''), undefined);
  assert.equal(totalFromContentRange(undefined), undefined);
  assert.equal(totalFromContentRange('nonsense'), undefined);
});

check('video and audio count as streamed, whatever the status', () => {
  assert.equal(isStreamedMedia({ mimeType: 'video/mp4', status: 206 }), true);
  assert.equal(isStreamedMedia({ mimeType: 'audio/mpeg', status: 200 }), true);
  assert.equal(isStreamedMedia({ mimeType: 'VIDEO/WEBM', status: 206 }), true);
});

check('an untyped partial response to a media element counts too', () => {
  assert.equal(isStreamedMedia({ mimeType: '', kind: 'media', status: 206 }), true);
  assert.equal(isStreamedMedia({ mimeType: 'application/octet-stream', kind: 'media', status: 206 }), true);
  // A whole-file response of unknown type is not something being played.
  assert.equal(isStreamedMedia({ mimeType: '', kind: 'media', status: 200 }), false);
});

check('ordinary resources are not streamed media', () => {
  assert.equal(isStreamedMedia({ mimeType: 'image/jpeg', status: 200 }), false);
  assert.equal(isStreamedMedia({ mimeType: 'text/html', kind: 'doc', status: 206 }), false);
  assert.equal(isStreamedMedia({}), false);
  assert.equal(isStreamedMedia(undefined), false);
});

// ---- blob-delivered media -------------------------------------------------
//
// A page that fetches an image by XHR and hands the bytes to a blob URL makes
// the real request look like a fetch, not an image. Rules are about content.

check('an image rule accepts an image fetched by XHR', () => {
  const xhr = entry({ kind: 'fetch', mimeType: 'image/jpeg' });
  assert.equal(rejectOnMetadata(images, xhr), null);
});

check('a video rule accepts video fetched by XHR, as it always did', () => {
  assert.equal(rejectOnMetadata(video, entry({ kind: 'fetch', mimeType: 'video/mp4' })), null);
});

check('the MIME does not let through something of another type', () => {
  // kindForMime gives 'img' only for image/*; JSON stays a fetch.
  assert.equal(rejectOnMetadata(images, entry({ kind: 'fetch', mimeType: 'application/json' })), 'kind');
  assert.equal(rejectOnMetadata(images, entry({ kind: 'fetch', mimeType: '' })), 'kind');
});

check('a rule naming fetch still only wants fetches', () => {
  const api = newRule({ name: 'API', kinds: ['fetch'], mimeContains: 'json' });
  assert.equal(rejectOnMetadata(api, entry({ kind: 'fetch', mimeType: 'application/json' })), null);
  assert.equal(rejectOnMetadata(api, entry()), 'kind');
});

// ---- sizes on a cached response -------------------------------------------

check('a cached response is judged on its declared length', () => {
  const rule = newRule({ name: 'Big', kinds: [], minBytes: 1024 });
  // Served from the HTTP cache: nothing crossed the wire, but the file is real.
  const cached = entry({ transferSize: 0, size: 4400 });
  assert.equal(rejectOnMetadata(rule, cached), null);
});

check('a transferred size is still preferred when there is one', () => {
  const rule = newRule({ name: 'Big', kinds: [], minBytes: 1024 });
  assert.equal(rejectOnMetadata(rule, entry({ transferSize: 400, size: 99_999 })), 'too small');
});

check('a genuinely small cached file is still rejected', () => {
  const rule = newRule({ name: 'Big', kinds: [], minBytes: 1024 });
  assert.equal(rejectOnMetadata(rule, entry({ transferSize: 0, size: 200 })), 'too small');
});

// ---- signed URLs ----------------------------------------------------------

check('a re-signed CDN URL keeps the same filename', () => {
  const base = 'https://cdn3.example.com/4601/9777.jpeg';
  const query = '?ngsw-bypass=true&Expires=%s&Key-Pair-Id=K23PG5J1AWEZX5&Signature=%s';
  const options = { base: 'archivist', folder: 'images', mime: 'image/jpeg' };
  const first = filenameFor(base + query.replace('%s', '1797300602').replace('%s', 'AAAA'), options);
  const later = filenameFor(base + query.replace('%s', '1799999999').replace('%s', 'ZZZZ'), options);
  assert.equal(first, later);
  assert.equal(first, 'archivist/cdn3.example.com/images/4601/9777.jpeg');
});

check('a query that names a variant still separates the files', () => {
  const options = { base: 'archivist', folder: '', mime: 'image/jpeg' };
  const small = filenameFor('https://x.test/a.jpg?w=200', options);
  const large = filenameFor('https://x.test/a.jpg?w=1600', options);
  assert.notEqual(small, large);
});

check('parameter order does not change the name', () => {
  const options = { base: 'archivist', folder: '', mime: 'image/jpeg' };
  assert.equal(
    filenameFor('https://x.test/a.jpg?w=200&h=100', options),
    filenameFor('https://x.test/a.jpg?h=100&w=200', options),
  );
});

check('an AWS-signed URL loses only its signing parameters', () => {
  const options = { base: 'archivist', folder: '', mime: 'image/jpeg' };
  const signed = 'https://b.s3.example.com/a.jpg?size=full&X-Amz-Signature=abc&X-Amz-Date=20260101';
  assert.equal(filenameFor(signed, options), filenameFor('https://b.s3.example.com/a.jpg?size=full', options));
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
