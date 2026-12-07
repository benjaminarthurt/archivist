// Talking to the offscreen document, and holding its blob URLs alive.
//
// A service worker cannot create a blob URL or decode an image, so anything
// that needs a DOM happens in offscreen/offscreen.js. Both the archiver and
// the manifest writer need it, so the plumbing lives here rather than in
// either of them.

let ready = null;

export function ensureOffscreen() {
  if (!ready) {
    ready = (async () => {
      if (await chrome.offscreen.hasDocument()) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen/offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Fetch, measure and hold archived responses for saving.',
      });
    })().catch((error) => {
      ready = null; // let the next call try again
      throw error;
    });
  }
  return ready;
}

/** Send one request to the offscreen document, starting it if need be. */
export async function askOffscreen(message) {
  try {
    await ensureOffscreen();
    return await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

export async function releaseBlob(blobUrl) {
  if (!blobUrl) return;
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'release', blobUrl });
  } catch {
    /* the document is gone, which revoked it anyway */
  }
}

// ------------------------------------------------------------------ blobs

const held = new Map(); // downloadId -> blob URL
let watching = false;

/** Keep a blob URL alive until chrome.downloads is finished reading it. */
export function holdUntilSettled(downloadId, blobUrl) {
  held.set(downloadId, blobUrl);
  if (watching) return;
  watching = true;
  chrome.downloads.onChanged.addListener((delta) => {
    const state = delta.state?.current;
    if (state !== 'complete' && state !== 'interrupted') return;
    const blob = held.get(delta.id);
    if (!blob) return;
    held.delete(delta.id);
    releaseBlob(blob);
  });
}
