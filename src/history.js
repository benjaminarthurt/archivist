// What ended up on disk.
//
// archive.js keeps a short in-memory activity log for the panel, but that log
// is lost whenever the service worker is evicted — and the whole point of an
// archive is being able to come back later and see what you got. So every
// saved file is also written to chrome.storage.local, newest last, along with
// a small thumbnail of the bytes that were actually saved.
//
// Thumbnails cost roughly 2 kB each, so only the newest MAX_THUMBS records
// keep theirs; older rows still list everything else about the file.

const KEY = 'archiveHistory';

export const MAX_RECORDS = 500;
export const MAX_THUMBS = 120;

/** Writes are serialised: three saves can settle at once. */
let chain = Promise.resolve();

export async function readHistory() {
  const got = await chrome.storage.local.get(KEY).catch(() => ({}));
  const records = got?.[KEY];
  return Array.isArray(records) ? records : [];
}

/** Record a file that chrome.downloads accepted. Returns when it is stored. */
export function noteSaved(record) {
  return queue((records) => trimHistory([...records, { state: 'saving', ...record }]));
}

/** Follow a download to its end, so a row can admit the file never landed. */
export function noteState(downloadId, patch) {
  return queue((records) => {
    const index = records.findIndex((r) => r.id === downloadId);
    if (index === -1) return null; // nothing to write
    const next = records.slice();
    next[index] = { ...next[index], ...patch };
    return next;
  });
}

/** Resolves once every queued write has landed. */
export function historySettled() {
  return chain;
}

export function clearHistory() {
  return queue(() => []);
}

/** Forget one row without touching the file on disk. */
export function forgetRecord(downloadId) {
  return queue((records) => {
    const next = records.filter((r) => r.id !== downloadId);
    return next.length === records.length ? null : next;
  });
}

function queue(transform) {
  chain = chain.then(async () => {
    const records = await readHistory();
    const next = transform(records);
    if (next === null) return;
    await chrome.storage.local.set({ [KEY]: next }).catch(() => {});
  });
  return chain;
}

// ------------------------------------------------------------------ pure part

/**
 * Cap the list and drop thumbnails that have aged out of the preview window.
 * Exported separately so it can be tested without a browser.
 */
export function trimHistory(records, { maxRecords = MAX_RECORDS, maxThumbs = MAX_THUMBS } = {}) {
  const kept = records.length > maxRecords ? records.slice(records.length - maxRecords) : records;
  const firstWithThumb = Math.max(0, kept.length - maxThumbs);
  return kept.map((record, index) => {
    if (index >= firstWithThumb || !record.thumb) return record;
    const { thumb, ...rest } = record;
    return rest;
  });
}

/** Group newest-first by host, for the Saved list. */
export function groupByHost(records) {
  const groups = new Map();
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const host = record.host || 'unknown';
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(record);
  }
  return [...groups.entries()].map(([host, items]) => ({
    host,
    items,
    bytes: items.reduce((sum, r) => sum + (r.bytes || 0), 0),
    at: items[0]?.at ?? 0,
  }));
}

/** Substring search over the fields a row actually shows. */
export function matchRecord(record, needle) {
  if (!needle) return true;
  const text = needle.toLowerCase();
  return (
    String(record.path || '').toLowerCase().includes(text) ||
    String(record.url || '').toLowerCase().includes(text) ||
    String(record.rule || '').toLowerCase().includes(text) ||
    String(record.host || '').toLowerCase().includes(text)
  );
}

// ------------------------------------------------------------------ manifest

const MANIFEST_NOTE =
  'Written by Archivist. Each entry is a response this host served while the ' +
  'site was browsed, saved to the path shown. "file" is relative to this ' +
  'manifest; "path" is relative to your Downloads folder, for anything that ' +
  'was saved before the destination folder changed.';

/**
 * The inventory that sits next to a host's archived files.
 *
 * `prefix` is the manifest's own folder under Downloads, e.g.
 * "archivist/birds.example.org". Records written under some earlier
 * destination folder still get listed, by their full path.
 */
export function buildManifest({ host, prefix, records, at = Date.now() }) {
  const files = records
    .slice()
    .sort((a, b) => (a.at || 0) - (b.at || 0))
    .map((record) => {
      const path = String(record.path || '');
      const inside = prefix && path.startsWith(`${prefix}/`);
      const entry = inside ? { file: path.slice(prefix.length + 1) } : { path };
      entry.url = record.url;
      entry.rule = record.rule;
      if (record.mime) entry.mime = record.mime;
      if (record.bytes) entry.bytes = record.bytes;
      if (record.width && record.height) {
        entry.width = record.width;
        entry.height = record.height;
      }
      if (record.duration) entry.seconds = Number(record.duration.toFixed(2));
      entry.savedAt = new Date(record.at).toISOString();
      // Worth keeping: it says the file came out of the page's own bytes.
      if (record.via && record.via !== 'fetch') entry.via = record.via;
      // Only a download Chrome reported as interrupted is known not to be
      // there. A row still marked 'saving' is simply one we never heard back
      // about, which is not the same thing as a missing file.
      if (record.state === 'interrupted') {
        entry.state = 'interrupted';
        if (record.error) entry.error = record.error;
      }
      return entry;
    });

  // The counts describe what should be in the folder, so a download that is
  // known to have failed is listed but not counted.
  const landed = files.filter((file) => file.state !== 'interrupted');

  return {
    archivist: {
      manifestVersion: 1,
      note: MANIFEST_NOTE,
      host,
      folder: prefix,
      writtenAt: new Date(at).toISOString(),
      files: landed.length,
      bytes: landed.reduce((sum, f) => sum + (f.bytes || 0), 0),
      ...(landed.length === files.length ? {} : { interrupted: files.length - landed.length }),
    },
    files,
  };
}
