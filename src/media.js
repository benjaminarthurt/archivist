// Streamed media, and why it needs its own moment.
//
// A <video> or <audio> element does not request a file and wait: it asks for a
// range and keeps the response open, pulling bytes as it plays. The request
// only completes when playback reaches the end — so an archiver that waits for
// completion saves a video the moment you finish watching it, and never if you
// stop halfway. Eager mode acts on the response headers instead, and fetches
// the whole file itself.

/**
 * The size of the whole file, from a Content-Range header.
 * `bytes 0-1023/51234` → 51234. An unknown total (`/*`) gives undefined.
 */
export function totalFromContentRange(value) {
  const match = /\/\s*(\d+)\s*$/.exec(String(value ?? ''));
  if (!match) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) ? total : undefined;
}

/** Does this response look like something being played rather than loaded? */
export function isStreamedMedia(entry) {
  const mime = String(entry?.mimeType || '').toLowerCase();
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return true;
  // A server that sends no usable type still says something with a partial
  // response to a media element.
  if (mime && mime !== 'application/octet-stream') return false;
  return entry?.kind === 'media' && entry?.status === 206;
}
