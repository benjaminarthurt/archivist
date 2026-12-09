// The archiver: watches completed requests, matches them against the rules in
// the panel, and saves what passes.
//
// It deliberately does not depend on deep capture. The offscreen document
// re-requests the URL with the page's own cookies and `cache: 'force-cache'`,
// so a resource the page just loaded normally comes straight back out of the
// HTTP cache. That keeps archiving available on any tab without attaching a
// debugger — at the cost that a server checking Referer may refuse.

import { broadcast } from './store.js';
import { base64Bytes, getRawBody, isDeep } from './deep.js';
import { blockedBy, compileBlocklist } from './blocklist.js';
import { isPlaylist } from './hls.js';
import { noteSaved, noteState } from './history.js';
import { isStreamedMedia } from './media.js';
import {
  cancelManifests,
  flushManifests,
  initManifests,
  scheduleManifest,
} from './manifest.js';
import { filenameFor } from './naming.js';
import { askOffscreen, holdUntilSettled, releaseBlob } from './offscreen-host.js';
import { needsProbe, readRules, rejectOnMedia, rejectOnMetadata } from './rules.js';

const MAX_CONCURRENT = 3;
const MAX_LOG = 200;
const MAX_SEEN = 5000;
// A body relayed out of deep capture crosses two message boundaries as base64,
// so there is a ceiling past which it is cheaper to admit defeat.
const MAX_RELAY_BYTES = 24 * 1024 * 1024;
const BLOB_NOTE =
  'blob URL — no address to fetch; saved from the request that supplied the bytes';

let rules = [];
let settings = null;
let ready = null;

/** The blocklist, compiled once per settings change rather than per request. */
let blocklist = [];
/** `pattern host` already reported, so a blocked CDN is said once, not 400 times. */
const announcedBlocks = new Set();

/** URLs already archived this session, so revisiting a page is cheap. */
const seen = new Set();

/**
 * Directories an HLS job has taken responsibility for.
 *
 * A playlist is archived as one file, built from every segment it names. Those
 * segments also arrive as requests of their own, and saving each one would
 * litter the folder with hundreds of unplayable fragments.
 */
const claimed = new Set();
const announcedClaims = new Set();

const queue = [];
let running = 0;

const log = [];
const totals = { saved: 0, skipped: 0, failed: 0, bytes: 0 };

// ------------------------------------------------------------------ config

export function initArchive() {
  initManifests({
    folder: () => settings?.folder || 'archivist',
    report: (host, result) => {
      announce(
        result.ok ? 'manifest' : 'failed',
        host,
        result.ok ? `${result.filename} · ${result.files} files` : result.error,
      );
    },
  });
  ready = refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.archiveRules || changes.archiveSettings) {
      ready = refresh();
    }
  });
  chrome.downloads.onChanged.addListener(onDownloadChanged);
  chrome.runtime.onMessage.addListener(onOffscreenReport);
  restoreSeen();
}

async function refresh() {
  const was = settings;
  const got = await readRules();
  rules = got.rules;
  settings = got.settings;

  const next = compileBlocklist(settings.blocklist);
  // Editing the list should let it speak again: otherwise a pattern added now
  // would block silently, having already "been said" under its old wording.
  if (describeBlocklist(next) !== describeBlocklist(blocklist)) announcedBlocks.clear();
  blocklist = next;

  // Switching archiving off is the moment to write out whatever is waiting;
  // switching the manifests off means dropping it instead.
  if (settings.manifest === false) cancelManifests();
  else if (was?.enabled && !settings.enabled) flushManifests();
}

export function archiveState() {
  return { settings, totals: { ...totals }, log: log.slice(-60) };
}

// ------------------------------------------------------------------ intake

/** Called by both collectors the moment a request finishes. */
export async function consider(entry) {
  if (!ready) return;
  await ready;
  if (!settings?.enabled) return;
  if (settings.scope === 'tab' && settings.tabId !== entry.tabId) return;
  if (entry.state !== 'done') return;
  if (entry.status !== undefined && (entry.status < 200 || entry.status >= 300)) return;
  if (entry.status === 204 || entry.method === 'HEAD') return;
  if (!/^https?:/i.test(entry.url)) {
    noteUnfetchable(entry);
    return;
  }
  if (isBlocked(entry)) return;
  if (seen.has(entry.url)) return;
  if (isPlaylist(entry)) {
    considerPlaylist(entry);
    return;
  }
  if (noteClaimed(entry)) return;

  for (const rule of rules) {
    if (rejectOnMetadata(rule, entry) !== null) continue;
    seen.add(entry.url);
    trimSeen();
    enqueue(entry, rule);
    return; // first matching rule wins, so files land in one place
  }
}

/**
 * Is this URL on the blocklist? Checked before the rules, so a blocked URL
 * costs nothing: no fetch, no measurement, no row in the Saved list.
 *
 * Said once per pattern and host. A sprite CDN can be several hundred requests
 * on one page, and a line per request would bury everything else — but saying
 * nothing at all is how the blob case became so hard to work out.
 */
function isBlocked(entry) {
  const pattern = blockedBy(entry.url, blocklist);
  if (!pattern) return false;
  const key = `${pattern} ${hostOf(entry.url)}`;
  if (!announcedBlocks.has(key)) {
    announcedBlocks.add(key);
    announce('skipped', entry.url, `blocked by ${pattern}`, 'blocklist');
  }
  return true;
}

/** The compiled list as one string, to tell one list from another. */
function describeBlocklist(compiled) {
  return compiled.map((entry) => entry.pattern).join('\n');
}

/**
 * An HLS playlist, archived as the video it indexes.
 *
 * The .m3u8 itself is a few hundred bytes of text, and its MIME says
 * `application/vnd.apple.mpegurl` -- nothing a rule about video would match.
 * What it stands for is video, so that is what the rules are shown.
 */
async function considerPlaylist(entry) {
  const view = {
    ...entry,
    kind: 'media',
    mimeType: 'video/mp2t',
    // The index's own length says nothing about the video's.
    size: undefined,
    transferSize: undefined,
  };
  for (const rule of rules) {
    if (rejectOnMetadata(rule, view) !== null) continue;
    seen.add(entry.url);
    trimSeen();
    // Claim before the work starts: the page is already pulling segments, and
    // every one of those is a request this archiver would otherwise consider.
    claimSegmentsOf(entry.url);
    enqueue(entry, rule, false, 'hls');
    return;
  }
}

function claimSegmentsOf(playlistUrl) {
  try {
    const parsed = new URL(playlistUrl);
    parsed.search = '';
    parsed.hash = '';
    const cut = parsed.href.lastIndexOf('/');
    if (cut > 0) claimed.add(parsed.href.slice(0, cut + 1));
  } catch {
    // An unparseable URL claims nothing, which only costs a wasted fetch.
  }
}

/**
 * Is this request a piece of a stream already being archived whole? Said once
 * per stream in the log, because silence is what made the blob case so hard to
 * work out -- but not once per segment, which would bury everything else.
 */
function noteClaimed(entry) {
  const url = String(entry.url || '');
  for (const prefix of claimed) {
    if (!url.startsWith(prefix)) continue;
    if (!announcedClaims.has(prefix)) {
      announcedClaims.add(prefix);
      announce('skipped', url, 'part of a stream being saved whole from its playlist', 'hls');
    }
    return true;
  }
  return false;
}

/**
 * A blob: row is the page handing itself bytes it already holds: there is no
 * address to fetch, and a blob URL belongs to the agent that made it, so the
 * offscreen document could not resolve it even if it tried. The file is
 * archived from the request that supplied those bytes instead.
 *
 * Worth a line in the log all the same, because a blob row carries the real
 * MIME and looks exactly like something a rule should have saved. Dropping it
 * in silence is what made this hard to work out.
 */
function noteUnfetchable(entry) {
  if (!/^blob:/i.test(entry.url)) return;
  if (seen.has(entry.url)) return;
  const rule = rules.find((candidate) => rejectOnMetadata(candidate, entry) === null);
  if (!rule) return;
  seen.add(entry.url);
  trimSeen();
  record('skipped', entry, rule, BLOB_NOTE, undefined, 'blob');
}

/**
 * Streamed media, acted on as soon as its headers arrive.
 *
 * The page's own request for a video stays open until playback reaches the
 * end, so waiting for it to finish means saving nothing unless the whole thing
 * is watched. Here the archiver fetches the file itself instead.
 */
export async function considerStart(entry) {
  if (!ready) return;
  await ready;
  if (!settings?.enabled || !settings.eagerMedia) return;
  if (settings.scope === 'tab' && settings.tabId !== entry.tabId) return;
  if (!isStreamedMedia(entry)) return;
  if (entry.status !== undefined && (entry.status < 200 || entry.status >= 300)) return;
  if (entry.method === 'HEAD') return;
  if (!/^https?:/i.test(entry.url)) return;
  if (isBlocked(entry)) return;
  if (seen.has(entry.url)) return;

  // Content-Length on a range response is the chunk, not the file. Judging a
  // size rule on that would reject an hour of video by its first few seconds,
  // so the whole-file size is used where the server stated it and left unknown
  // otherwise — the real bytes are checked again once they are in hand.
  const whole = {
    ...entry,
    size: entry.totalBytes,
    transferSize: undefined,
    state: 'done',
  };

  for (const rule of rules) {
    if (rejectOnMetadata(rule, whole) !== null) continue;
    seen.add(entry.url);
    trimSeen();
    enqueue(whole, rule, true);
    return;
  }
}

function enqueue(entry, rule, eager = false, mode = 'file') {
  queue.push({ entry, rule, eager, mode });
  pump();
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running += 1;
    run(job).finally(() => {
      running -= 1;
      pump();
    });
  }
}

// ------------------------------------------------------------------ the work

async function run({ entry, rule, eager, mode }) {
  const want = {
    wantDimensions: rule.minPixels > 0,
    wantDuration: rule.minSeconds > 0,
    // The Saved list shows a thumbnail of the bytes that were written, so ask
    // for one whenever the response looks like something with a picture in it.
    // A playlist's own MIME looks like text; what it indexes does not.
    wantThumb: mode === 'hls' ? true : looksVisual(entry),
  };

  if (mode === 'hls') {
    await runPlaylist(entry, rule, want);
    return;
  }

  let via = 'fetch';
  let result = await askOffscreen({
    type: 'probe',
    url: entry.url,
    // The cache holds only part of a video the page is still playing, so an
    // eager fetch asks the network for the whole thing.
    preferCache: !eager,
    ...want,
  });

  if (!result?.ok) {
    // The usual cause is a server that checks Referer and refuses a request
    // that did not come from its own page. Deep capture already holds the bytes
    // the page itself received, so use those when they are available.
    const refusal = result?.error || 'could not fetch';
    const salvaged = await fromDeepCapture(entry, want);
    if (salvaged?.ok) {
      result = salvaged;
      via = 'deep';
    } else {
      seen.delete(entry.url); // let a later attempt, with deep on, try again
      record('failed', entry, rule, salvageNote(entry, refusal, salvaged), undefined, via);
      return;
    }
  }

  const probe = {
    bytes: result.bytes,
    width: result.width,
    height: result.height,
    duration: result.duration,
  };

  const reason = needsProbe(rule) || rule.minBytes > 0 ? rejectOnMedia(rule, probe) : null;
  if (reason) {
    seen.delete(entry.url); // it may pass under a different rule later
    await releaseBlob(result.blobUrl);
    record('skipped', entry, rule, reason, probe, via);
    return;
  }

  const filename = filenameFor(entry.url, {
    base: settings.folder,
    folder: rule.folder,
    mime: result.mime || entry.mimeType,
  });
  try {
    const id = await chrome.downloads.download({
      url: result.blobUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    holdUntilSettled(id, result.blobUrl);
    totals.saved += 1;
    totals.bytes += probe.bytes;
    record('saved', entry, rule, filename, probe, via);
    noteSaved({
      id,
      at: Date.now(),
      url: entry.url,
      host: hostOf(entry.url),
      path: filename,
      rule: rule.name,
      mime: result.mime || entry.mimeType || '',
      via,
      bytes: probe.bytes,
      width: probe.width,
      height: probe.height,
      duration: probe.duration,
      thumb: result.thumb,
    });
    if (settings.manifest !== false) scheduleManifest(hostOf(entry.url));
  } catch (error) {
    await releaseBlob(result.blobUrl);
    record('failed', entry, rule, String(error?.message || error), probe, via);
  }
}

/**
 * One playlist in, one video file out.
 *
 * There is no deep-capture fallback here: what the debugger holds for this
 * request is the playlist text, not the segments, so a refusal is final.
 */
async function runPlaylist(entry, rule, want) {
  announce('working', entry.url, 'reading the playlist', rule.name);
  const result = await askOffscreen({ type: 'hls', url: entry.url, ...want });
  if (!result?.ok) {
    seen.delete(entry.url);
    record('failed', entry, rule, result?.error || 'could not build the video', undefined, 'hls');
    return;
  }

  const probe = {
    bytes: result.bytes,
    width: result.width,
    height: result.height,
    duration: result.duration,
  };
  const reason = needsProbe(rule) || rule.minBytes > 0 ? rejectOnMedia(rule, probe) : null;
  if (reason) {
    seen.delete(entry.url);
    await releaseBlob(result.blobUrl);
    record('skipped', entry, rule, reason, probe, 'hls');
    return;
  }

  const filename = filenameFor(entry.url, {
    base: settings.folder,
    folder: rule.folder,
    mime: result.mime,
    // The request is named .m3u8; the bytes are the joined video.
    extension: result.ext,
  });
  try {
    const id = await chrome.downloads.download({
      url: result.blobUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    holdUntilSettled(id, result.blobUrl);
    totals.saved += 1;
    totals.bytes += probe.bytes;
    const note = result.live
      ? `${filename} · ${result.segments} segments · still being written`
      : `${filename} · ${result.segments} segments`;
    record('saved', entry, rule, note, probe, 'hls');
    noteSaved({
      id,
      at: Date.now(),
      url: entry.url,
      host: hostOf(entry.url),
      path: filename,
      rule: rule.name,
      mime: result.mime,
      via: 'hls',
      bytes: probe.bytes,
      width: probe.width,
      height: probe.height,
      duration: probe.duration,
      thumb: result.thumb,
    });
    if (settings.manifest !== false) scheduleManifest(hostOf(entry.url));
  } catch (error) {
    await releaseBlob(result.blobUrl);
    record('failed', entry, rule, String(error?.message || error), probe, 'hls');
  }
}

/** Second chance: the bytes Chrome already handed the page. */
async function fromDeepCapture(entry, want) {
  if (!isDeep(entry.tabId) || !entry.cdpId) return null;

  const raw = await getRawBody(entry.tabId, entry.key);
  if (!raw.ok) return { ok: false, error: raw.error };

  const size = raw.base64Encoded ? base64Bytes(raw.body) : raw.body.length;
  if (size > MAX_RELAY_BYTES) {
    return { ok: false, error: `${Math.round(size / 1048576)} MB is too large to relay` };
  }

  return askOffscreen({
    type: 'wrap',
    body: raw.body,
    base64Encoded: raw.base64Encoded,
    mime: entry.mimeType,
    ...want,
  });
}

function looksVisual(entry) {
  const mime = String(entry.mimeType || '');
  if (mime.startsWith('image/') || mime.startsWith('video/')) return true;
  // A server that sends no Content-Type still tells us something by kind.
  return !mime && (entry.kind === 'img' || entry.kind === 'media');
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

function salvageNote(entry, refusal, salvaged) {
  if (salvaged?.error) return `${refusal}; deep capture: ${salvaged.error}`;
  if (!isDeep(entry.tabId)) {
    return `${refusal} — turn on Deep capture and reload to save it from the page's own bytes`;
  }
  return refusal;
}

/**
 * Progress from the offscreen document, at quarters of a long join, so a video
 * of a thousand segments does not look like a hang.
 */
function onOffscreenReport(msg) {
  if (msg?.type !== 'hlsProgress') return undefined;
  announce('working', msg.url, `${msg.done} of ${msg.total} segments`, 'hls');
  return undefined;
}

// ------------------------------------------------------------------ downloads

/**
 * Follow a download to its end, so the Saved list and the manifest can admit
 * that a file never actually landed. Releasing the blob is not done here:
 * offscreen-host.js holds those and lets them go on the same event.
 */
function onDownloadChanged(delta) {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  // This fires for every download in the browser; noteState does nothing for
  // an id the archive never wrote.
  noteState(delta.id, {
    state,
    error: state === 'interrupted' ? delta.error?.current || 'interrupted' : undefined,
  });
}

// ------------------------------------------------------------------ log

/** A one-line event that is not about a single request. */
function announce(action, subject, detail, label = 'manifest') {
  if (action === 'failed') totals.failed += 1;
  if (action === 'skipped') totals.skipped += 1;
  const event = { at: Date.now(), action, url: subject, rule: label, detail };
  log.push(event);
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  broadcast({ type: 'archive', event, totals: { ...totals } });
}

function record(action, entry, rule, detail, probe, via) {
  if (action === 'skipped') totals.skipped += 1;
  if (action === 'failed') totals.failed += 1;
  const event = {
    at: Date.now(),
    action,
    url: entry.url,
    rule: rule.name,
    detail,
    via,
    bytes: probe?.bytes,
    width: probe?.width,
    height: probe?.height,
    duration: probe?.duration,
  };
  log.push(event);
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  broadcast({ type: 'archive', event, totals: { ...totals } });
}

// ------------------------------------------------------------------ dedupe

function trimSeen() {
  if (seen.size <= MAX_SEEN) return;
  const keep = [...seen].slice(-Math.floor(MAX_SEEN * 0.8));
  seen.clear();
  for (const url of keep) seen.add(url);
}

async function restoreSeen() {
  const got = await chrome.storage.session.get('archivedUrls').catch(() => ({}));
  if (Array.isArray(got?.archivedUrls)) for (const url of got.archivedUrls) seen.add(url);
}

export function persistSeen() {
  return chrome.storage.session
    .set({ archivedUrls: [...seen].slice(-MAX_SEEN) })
    .catch(() => {});
}

/**
 * Forget what this session has handled: the URLs archived, and the streams
 * whose segments are covered by a playlist job. Used when the rules change
 * enough that past decisions should not stand, and by the tests between cases.
 */
export function resetSeen() {
  seen.clear();
  claimed.clear();
  announcedClaims.clear();
  announcedBlocks.clear();
  chrome.storage.session.remove('archivedUrls').catch(() => {});
}
