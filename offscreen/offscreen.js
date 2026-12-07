// The archiver's hands.
//
// An MV3 service worker cannot create blob URLs and has no way to decode an
// image or read a media file's duration, so everything that needs a DOM or a
// URL object happens here. The worker decides; this document fetches, measures
// and hands back a blob URL for chrome.downloads to save.

const PROBE_TIMEOUT_MS = 15000;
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

async function measure(blob, mime, { wantDimensions, wantDuration, wantThumb }) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    if (mime.startsWith('image/')) {
      if (!wantDimensions && !wantThumb) return {};
      // An <img> handles every format the browser can render, SVG included,
      // which createImageBitmap does not.
      const img = new Image();
      if (!(await ready(img, objectUrl, 'load'))) return {};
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
      if (!(await ready(video, objectUrl, event))) return {};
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
      if (!(await ready(audio, objectUrl, 'loadedmetadata'))) return {};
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
function ready(element, objectUrl, readyEvent) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    element.addEventListener(readyEvent, () => finish(true), { once: true });
    element.addEventListener('error', () => finish(false), { once: true });
    element.src = objectUrl;
  });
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
