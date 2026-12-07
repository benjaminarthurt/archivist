// The per-tab request log, shared by both collectors, plus the plumbing that
// pushes changes out to open panels and survives a service-worker eviction.

const MAX_PER_TAB = 2000;
const FLUSH_MS = 100;
const CHECKPOINT_MS = 1500;
const CHECKPOINT_TAIL = 300;

/** @type {Map<number, {order: string[], entries: Map<string, object>}>} */
export const logs = new Map();

/** Tabs currently under deep (chrome.debugger) capture. */
export const deepTabs = new Set();

export const settings = { recording: true, preserveLog: false };

const ports = new Set();
const dirty = new Map(); // tabId -> Set<entry key>
let flushTimer = null;
let checkpointTimer = null;

// ------------------------------------------------------------------ settings

export function applySettings(patch) {
  Object.assign(settings, patch);
  chrome.storage.local.set({ settings: { ...settings } });
  broadcast({ type: 'settings', settings: { ...settings } });
}

export async function loadSettings() {
  const got = await chrome.storage.local.get('settings').catch(() => ({}));
  if (got?.settings) {
    Object.assign(settings, got.settings);
    broadcast({ type: 'settings', settings: { ...settings } });
  }
}

// ------------------------------------------------------------------ the log

export function logFor(tabId) {
  let log = logs.get(tabId);
  if (!log) {
    log = { order: [], entries: new Map() };
    logs.set(tabId, log);
  }
  return log;
}

export function addEntry(tabId, entry) {
  const log = logFor(tabId);
  log.entries.set(entry.key, entry);
  log.order.push(entry.key);
  while (log.order.length > MAX_PER_TAB) {
    log.entries.delete(log.order.shift());
  }
  markDirty(tabId, entry.key);
  return entry;
}

export function getEntry(tabId, key) {
  if (key === undefined) return undefined;
  return logs.get(tabId)?.entries.get(key);
}

export function snapshot(tabId) {
  const log = logs.get(tabId);
  if (!log) return [];
  return log.order.map((key) => log.entries.get(key)).filter(Boolean);
}

export function clearLog(tabId, { announce = true } = {}) {
  logs.delete(tabId);
  dirty.delete(tabId);
  if (announce) broadcast({ type: 'cleared', tabId });
  chrome.storage.session.remove(`log:${tabId}`).catch(() => {});
}

// ------------------------------------------------------------------ fan-out

export function markDirty(tabId, key) {
  let keys = dirty.get(tabId);
  if (!keys) dirty.set(tabId, (keys = new Set()));
  keys.add(key);
  if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_MS);
  checkpointSoon();
}

function flush() {
  flushTimer = null;
  for (const [tabId, keys] of dirty) {
    const log = logs.get(tabId);
    if (!log) continue;
    const entries = [];
    for (const key of keys) {
      const entry = log.entries.get(key);
      if (entry) entries.push(entry);
    }
    if (entries.length) broadcast({ type: 'patch', tabId, entries });
  }
  dirty.clear();
}

// Completion hook: the archiver subscribes here rather than either collector
// knowing it exists.
const doneHandlers = [];
const startHandlers = [];

export function onEntryDone(handler) {
  doneHandlers.push(handler);
}

/** Called when the response headers land, which for streamed media is the
 *  only moment the archiver gets until playback reaches the end. */
export function onEntryStart(handler) {
  startHandlers.push(handler);
}

export function entryDone(entry) {
  notify(doneHandlers, entry);
}

export function entryStarted(entry) {
  notify(startHandlers, entry);
}

function notify(handlers, entry) {
  for (const handler of handlers) {
    try {
      handler(entry);
    } catch {
      /* a bad subscriber must not break collection */
    }
  }
}

export function addPort(port) {
  ports.add(port);
}

export function removePort(port) {
  ports.delete(port);
  if (ports.size === 0) checkpoint();
}

export function portCount() {
  return ports.size;
}

export function broadcast(message) {
  for (const port of ports) {
    try {
      port.postMessage(message);
    } catch {
      ports.delete(port);
    }
  }
}

// ------------------------------------------------------------------ recovery

function checkpointSoon() {
  // While a panel is open its port keeps this worker alive and the panel holds
  // the log itself, so there is nothing to recover from and nothing to write.
  if (ports.size > 0 || checkpointTimer !== null) return;
  checkpointTimer = setTimeout(checkpoint, CHECKPOINT_MS);
}

async function checkpoint() {
  clearTimeout(checkpointTimer);
  checkpointTimer = null;
  const payload = {};
  for (const [tabId, log] of logs) {
    const tail = log.order.slice(-CHECKPOINT_TAIL);
    payload[`log:${tabId}`] = tail
      .map((key) => log.entries.get(key))
      .filter(Boolean)
      // Frames and bodies are the bulky part and are cheap to lose.
      .map(({ frames, ...rest }) => rest);
  }
  try {
    await chrome.storage.session.set(payload);
  } catch {
    /* quota or shutdown; the live log is still authoritative */
  }
}

let restored = null;

export function restoreOnce() {
  if (!restored) {
    restored = (async () => {
      const all = await chrome.storage.session.get(null).catch(() => ({}));
      for (const [storageKey, entries] of Object.entries(all || {})) {
        if (!storageKey.startsWith('log:') || !Array.isArray(entries)) continue;
        const tabId = Number(storageKey.slice(4));
        if (logs.has(tabId)) continue; // live data wins
        const log = logFor(tabId);
        for (const entry of entries) {
          log.entries.set(entry.key, entry);
          log.order.push(entry.key);
        }
      }
    })().catch(() => {});
  }
  return restored;
}
