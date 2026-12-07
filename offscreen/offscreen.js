// The archiver's hands.
//
// An MV3 service worker cannot create blob URLs and has no way to decode an
// image or read a media file's duration, so everything that needs a DOM or a
// URL object happens here. The worker decides; this document fetches, measures
// and hands back a blob URL for chrome.downloads to save.

import {
  containerFor,
  ivFor,
  looksLikePlaylist,
  parsePlaylist,
  pickVariant,
} from '../src/hls.js';

const PROBE_TIMEOUT_MS = 15000;
/** A joined video is measured from its own bytes, which takes longer to load. */
const JOIN_TIMEOUT_MS = 60000;
/** Segment fetches in flight. Enough to saturate a link, few enough to be polite. */
const HLS_CONCURRENCY = 6;
/**
 * Ceilings, so a live stream cannot run until something breaks.
 *
 * Each segment is turned into a Blob as it arrives rather than being kept as
 * an array of bytes, which is what makes numbers this size reasonable: Chrome
 * backs a large Blob with disk, so a long video no longer has to fit in the
 * offscreen document's heap all at once. 20,000 segments is around 22 hours at
 * the usual four seconds each.
 */
const HLS_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const HLS_MAX_SEGMENTS = 20000;
/** Longest edge of the preview kept for the Saved list. */
const THUMB_MAX = 72;

/** blob URL -> true, so the worker can release them when a download settles. */
const held = new Set();

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.target !== 'offscreen') return undefined;

  if (msg.type === 'probe') {
    probe(msg).then(respond, (error) => respond({ ok: false, error: String(error?.message || error) }));
    return true; // respond asynchronously
  }

  if (msg.type === 'wrap') {
    wrap(msg).then(respond, (error) => respond({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (msg.type === 'hls') {
    hls(msg).then(respond, (error) => respond({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (msg.type === 'release') {
    release(msg.blobUrl);
    respond({ ok: true });
    return true;
  }

  return undefined;
});

function release(blobUrl) {
  if (!blobUrl || !held.has(blobUrl)) return;
  URL.revokeObjectURL(blobUrl);
  held.delete(blobUrl);
}

async function probe({ url, preferCache = true, wantDimensions, wantDuration, wantThumb }) {
  let response;
  try {
    // force-cache serves straight from the HTTP cache when the page just loaded
    // this resource, so archiving usually costs no extra request. A video the
    // page is still playing is only partly cached, so eager jobs skip it.
    response = await fetch(url, {
      credentials: 'include',
      cache: preferCache ? 'force-cache' : 'default',
    });
  } catch {
    response = await fetch(url, { credentials: 'include' });
  }
  if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };

  const blob = await response.blob();
  if (blob.size === 0) return { ok: false, error: 'empty response' };

  const mime = blob.type || response.headers.get('content-type')?.split(';')[0] || '';
  const result = { ok: true, bytes: blob.size, mime };

  if (wantDimensions || wantDuration || wantThumb) {
    Object.assign(result, await measure(blob, mime, { wantDimensions, wantDuration, wantThumb }));
  }

  const blobUrl = URL.createObjectURL(blob);
  held.add(blobUrl);
  result.blobUrl = blobUrl;
  return result;
}

/**
 * The same work as probe(), but over bytes the caller already has — the deep
 * collector's copy of what the page actually received. Used when re-requesting
 * the URL is refused, which is what a Referer check looks like from here.
 */
async function wrap({ body, base64Encoded, mime, wantDimensions, wantDuration, wantThumb }) {
  let blob;
  if (base64Encoded) {
    // Letting fetch decode a data: URL is far faster than atob in a loop.
    const decoded = await fetch(`data:${mime || 'application/octet-stream'};base64,${body}`);
    blob = await decoded.blob();
  } else {
    blob = new Blob([body], { type: mime || 'application/octet-stream' });
  }
  if (blob.size === 0) return { ok: false, error: 'empty body' };

  const type = blob.type || mime || '';
  const result = { ok: true, bytes: blob.size, mime: type };
  if (wantDimensions || wantDuration || wantThumb) {
    Object.assign(result, await measure(blob, type, { wantDimensions, wantDuration, wantThumb }));
  }

  const blobUrl = URL.createObjectURL(blob);
  held.add(blobUrl);
  result.blobUrl = blobUrl;
  return result;
}

async function measure(blob, mime, { wantDimensions, wantDuration, wantThumb, timeout }) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    if (mime.startsWith('image/')) {
      if (!wantDimensions && !wantThumb) return {};
      // An <img> handles every format the browser can render, SVG included,
      // which createImageBitmap does not.
      const img = new Image();
      if (!(await ready(img, objectUrl, 'load', timeout))) return {};
      const out = {
        width: img.naturalWidth || undefined,
        height: img.naturalHeight || undefined,
      };
      if (wantThumb) out.thumb = thumbFrom(img, out.width, out.height);
      return out;
    }

    if (mime.startsWith('video/')) {
      const video = document.createElement('video');
      video.muted = true;
      // Metadata is enough for size and duration; a thumbnail needs a frame.
      video.preload = wantThumb ? 'auto' : 'metadata';
      const event = wantThumb ? 'loadeddata' : 'loadedmetadata';
      if (!(await ready(video, objectUrl, event, timeout))) return {};
      const out = {
        width: video.videoWidth || undefined,
        height: video.videoHeight || undefined,
        duration: Number.isFinite(video.duration) ? video.duration : undefined,
      };
      if (wantThumb) out.thumb = thumbFrom(video, out.width, out.height);
      return out;
    }

    if (mime.startsWith('audio/')) {
      if (!wantDuration) return {};
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      if (!(await ready(audio, objectUrl, 'loadedmetadata', timeout))) return {};
      return { duration: Number.isFinite(audio.duration) ? audio.duration : undefined };
    }

    return {};
  } catch {
    // A rule that asked for dimensions will reject on their absence, which is
    // the honest outcome for a file we could not decode.
    return {};
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Resolves true once the element has what we need, false if it never will. */
function ready(element, objectUrl, readyEvent, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    element.addEventListener(readyEvent, () => finish(true), { once: true });
    element.addEventListener('error', () => finish(false), { once: true });
    element.src = objectUrl;
  });
}

// ------------------------------------------------------------------ HLS
//
// A playlist is the unit of work: fetch the index, fetch every segment it
// names, join them in order and hand back one blob. This is what the browser's
// own streaming buffer does with the same bytes, which is why a plain
// concatenation plays -- MPEG-TS is designed to be spliced, and fMP4 needs
// only its init segment in front.

async function hls({ url, wantDimensions, wantDuration, wantThumb }) {
  const top = await fetchText(url);
  if (!top.ok) return top;
  if (!looksLikePlaylist(top.text)) return { ok: false, error: 'not an HLS playlist' };

  let playlist = parsePlaylist(top.text, url);
  let chosen;

  if (playlist.kind === 'master') {
    chosen = pickVariant(playlist.variants);
    if (!chosen) return { ok: false, error: 'master playlist names no variants' };
    const variant = await fetchText(chosen.url);
    if (!variant.ok) return variant;
    playlist = parsePlaylist(variant.text, chosen.url);
    if (playlist.kind !== 'media') {
      return { ok: false, error: 'the chosen variant is not a media playlist' };
    }
  }

  const total = playlist.segments.length;
  if (!total) return { ok: false, error: 'playlist lists no segments' };
  if (total > HLS_MAX_SEGMENTS) {
    return {
      ok: false,
      error: `${total} segments is past the ${HLS_MAX_SEGMENTS} ceiling`,
    };
  }

  const method = playlist.encryption?.method;
  if (method && method !== 'AES-128') {
    // SAMPLE-AES encrypts inside the elementary stream; joining the parts would
    // produce a file nothing can play, which is worse than refusing.
    return { ok: false, error: `${method} encryption is not supported` };
  }

  const parts = new Array(total);
  let bytes = 0;

  let init;
  if (playlist.initUrl) {
    const got = await fetchBytes(playlist.initUrl);
    if (!got.ok) return { ok: false, error: `init segment: ${got.error}` };
    init = new Blob([got.bytes]);
    bytes += init.size;
  }

  const keys = new Map();
  let failed = null;
  let done = 0;
  let next = 0;
  // Quarters only: a 900-segment video would otherwise bury the log.
  let reported = 0;

  async function worker() {
    for (;;) {
      const slot = next;
      next += 1;
      if (slot >= total || failed) return;
      const segment = playlist.segments[slot];
      const got = await fetchBytes(segment.url);
      if (!got.ok) {
        // One missing segment leaves a hole in the middle of the video. Better
        // to say so than to write a file that silently skips a few seconds.
        failed = `segment ${slot + 1} of ${total}: ${got.error}`;
        return;
      }
      let data = got.bytes;
      if (segment.encryption) {
        const plain = await decrypt(data, segment, keys);
        if (!plain.ok) {
          failed = plain.error;
          return;
        }
        data = plain.bytes;
      }
      // A Blob, not the bytes: this hands the data to Chrome's blob store,
      // which can page it to disk, and lets the decoded array be collected.
      // Keeping every segment as a Uint8Array is what used to put a ceiling on
      // the length of video that could be archived.
      parts[slot] = new Blob([data]);
      bytes += parts[slot].size;
      data = undefined;
      done += 1;
      if (bytes > HLS_MAX_BYTES) {
        failed = `past the ${Math.round(HLS_MAX_BYTES / 1073741824)} GB ceiling`;
        return;
      }
      const quarter = Math.floor((done / total) * 4);
      if (quarter > reported && quarter < 4) {
        reported = quarter;
        progress(url, done, total);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(HLS_CONCURRENCY, total) }, worker));
  if (failed) return { ok: false, error: failed };
  if (parts.some((part) => part === undefined)) return { ok: false, error: 'a segment never arrived' };

  const container = containerFor(playlist);
  const blob = new Blob(init ? [init, ...parts] : parts, { type: container.mime });
  if (blob.size === 0) return { ok: false, error: 'the segments were empty' };

  const result = {
    ok: true,
    bytes: blob.size,
    mime: container.mime,
    ext: container.ext,
    segments: total,
    live: playlist.live,
    // The playlist's own durations add up to the real length, which is worth
    // more than what a <video> reports about a bare concatenation.
    duration: playlist.duration,
    width: chosen?.width,
    height: chosen?.height,
  };

  if (wantDimensions || wantDuration || wantThumb) {
    const measured = await measure(blob, container.mime, {
      wantDimensions,
      wantDuration,
      wantThumb,
      timeout: JOIN_TIMEOUT_MS,
    });
    // The playlist is the better authority on size and length; the decoded
    // bytes only fill in what it did not say.
    result.width = result.width ?? measured.width;
    result.height = result.height ?? measured.height;
    result.duration = result.duration ?? measured.duration;
    if (measured.thumb) result.thumb = measured.thumb;
  }

  const blobUrl = URL.createObjectURL(blob);
  held.add(blobUrl);
  result.blobUrl = blobUrl;
  return result;
}

/** AES-128-CBC, with the key fetched once and reused across segments. */
async function decrypt(data, segment, keys) {
  const uri = segment.encryption?.uri;
  if (!uri) return { ok: false, error: 'encrypted with no key URI' };
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: ivFor(segment.encryption, segment.sequence) },
      await keyFor(uri, keys),
      data,
    );
    return { ok: true, bytes: new Uint8Array(plain) };
  } catch (error) {
    return { ok: false, error: `could not decrypt: ${String(error?.message || error)}` };
  }
}

/**
 * The key, fetched once however many segments want it.
 *
 * What is cached is the promise, not the key: several segment workers run at
 * once, and caching only the result means every one of them misses the cache
 * before the first fetch returns, asking the CDN for the same key once per
 * segment.
 */
function keyFor(uri, keys) {
  if (!keys.has(uri)) {
    keys.set(
      uri,
      (async () => {
        const got = await fetchBytes(uri);
        if (!got.ok) throw new Error(`key: ${got.error}`);
        return crypto.subtle.importKey('raw', got.bytes, { name: 'AES-CBC' }, false, ['decrypt']);
      })(),
    );
  }
  return keys.get(uri);
}

async function fetchText(url) {
  try {
    const response = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    return { ok: true, text: await response.text() };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

async function fetchBytes(url) {
  try {
    // A segment the page already played is in the cache; one it has not reached
    // is not, and comes off the network.
    const response = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const buffer = await response.arrayBuffer();
    return { ok: true, bytes: new Uint8Array(buffer) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

/** Fire and forget: a long join should not look like a hang. */
function progress(url, done, total) {
  try {
    chrome.runtime.sendMessage({ type: 'hlsProgress', url, done, total }).catch(() => {});
  } catch {
    // No receiver, which is fine -- this is only for the log.
  }
}

/** A small JPEG of what was saved, for the Saved list. */
function thumbFrom(source, width, height) {
  if (!width || !height) return undefined;
  const scale = Math.min(1, THUMB_MAX / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  try {
    // JPEG has no alpha, so paint a background rather than let it come out black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    // At this size a JPEG is a couple of kB; a PNG of a photo is ten times that.
    return canvas.toDataURL('image/jpeg', 0.6);
  } catch {
    return undefined; // a tainted canvas, which same-origin blob bytes never give
  }
}
