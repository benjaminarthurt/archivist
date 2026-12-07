// Keeping each host's manifest current while files land.
//
// Writing one per saved file would mean a download per file and a manifest
// rewritten dozens of times for the same folder, so a host is written out only
// once the files for it stop arriving — or once it has waited long enough that
// leaving it stale is worse than the extra write.
//
// Timers here live in the service worker, which stays alive while the rail is
// open. Anything still pending is flushed when the panel closes, so a quiet
// worker never takes an unwritten manifest down with it.

import { buildManifest, historySettled, readHistory } from './history.js';
import { manifestPathFor } from './naming.js';
import { askOffscreen, holdUntilSettled } from './offscreen-host.js';

/** How long a host must go without a new file before it is written. */
export const QUIET_MS = 15_000;
/** How long a host may wait while files keep arriving. */
export const MAX_WAIT_MS = 90_000;

let quietMs = QUIET_MS;
let maxWaitMs = MAX_WAIT_MS;

/** host -> { first, timer } */
const pending = new Map();

let folderOf = () => 'archivist';
let onWrite = () => {};

export function initManifests({ folder, report, quiet, maxWait } = {}) {
  if (folder) folderOf = folder;
  if (report) onWrite = report;
  // Overridable so the timing can be tested without waiting a minute and a half.
  if (quiet !== undefined) quietMs = quiet;
  if (maxWait !== undefined) maxWaitMs = maxWait;
}

/** A file landed for this host; its manifest is now out of date. */
export function scheduleManifest(host) {
  if (!host) return;
  const now = Date.now();
  const entry = pending.get(host) || { first: now, timer: null };
  entry.first = entry.first || now;
  clearTimeout(entry.timer);

  // Wait for quiet, but never past the cap measured from the first file.
  const remaining = Math.max(0, entry.first + maxWaitMs - now);
  entry.timer = setTimeout(() => writeHost(host), Math.min(quietMs, remaining));
  pending.set(host, entry);
}

/** Write every host that is waiting, now. */
export async function flushManifests() {
  const hosts = [...pending.keys()];
  for (const host of hosts) await writeHost(host);
}

export function pendingHosts() {
  return [...pending.keys()];
}

/** Drop what is waiting without writing it — archiving was switched off. */
export function cancelManifests() {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
}

async function writeHost(host) {
  const entry = pending.get(host);
  if (entry) clearTimeout(entry.timer);
  pending.delete(host);

  // A save that is still being written down belongs in this manifest.
  await historySettled();
  const records = (await readHistory()).filter((r) => (r.host || 'unknown') === host);
  if (!records.length) return;

  const result = await writeManifestFile({ host, records, folder: folderOf() });
  onWrite(host, result);
}

/**
 * Build a host's manifest and hand it to chrome.downloads.
 * Shared with the panel's own manifest button through buildManifest().
 */
export async function writeManifestFile({ host, records, folder }) {
  const filename = manifestPathFor(folder, host);
  const prefix = filename.split('/').slice(0, 2).join('/');
  const manifest = buildManifest({ host, prefix, records });

  const wrapped = await askOffscreen({
    type: 'wrap',
    body: JSON.stringify(manifest, null, 2),
    base64Encoded: false,
    mime: 'application/json',
  });
  if (!wrapped?.ok) return { ok: false, error: wrapped?.error || 'could not build the manifest' };

  try {
    const id = await chrome.downloads.download({
      url: wrapped.blobUrl,
      filename,
      // Re-writing replaces the old one rather than leaving manifest (1).json.
      conflictAction: 'overwrite',
      saveAs: false,
    });
    holdUntilSettled(id, wrapped.blobUrl);
    return { ok: true, filename, files: manifest.archivist.files };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
