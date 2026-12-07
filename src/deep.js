// Opt-in collector built on chrome.debugger (the DevTools protocol).
//
// It sees everything the Network tab sees — real transfer sizes, the full
// timing breakdown, response bodies, WebSocket frames — at the cost of
// attaching a debugger to the tab, which makes Chrome show its "... is being
// debugged" banner and locks DevTools out of that tab. Strictly per-tab and
// strictly opt-in; shallow.js stands down for any tab listed in deepTabs.

import { kindForCdp } from './kinds.js';
import { totalFromContentRange } from './media.js';
import {
  addEntry,
  broadcast,
  clearLog,
  deepTabs,
  entryDone,
  entryStarted,
  getEntry,
  markDirty,
  settings,
} from './store.js';

const PROTOCOL = '1.3';
const MAX_FRAMES = 200;
const MAX_BODY_CHARS = 512 * 1024;

/** tabId -> per-attachment bookkeeping. */
const sessions = new Map();
let attachSeq = 0;

function session(tabId) {
  return sessions.get(tabId);
}

// ------------------------------------------------------------------ attach

export async function attach(tabId) {
  if (sessions.has(tabId)) return { ok: true };
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL);
  } catch (error) {
    return { ok: false, error: describe(error) };
  }

  const state = {
    seq: ++attachSeq,
    keys: new Map(), // cdp requestId -> entry key
    hops: new Map(), // cdp requestId -> redirect hop
    starts: new Map(), // entry key -> { wallMs, monotonic }
    pendingExtra: new Map(), // cdp requestId -> buffered extra-info events
    mainFrameId: null,
  };
  sessions.set(tabId, state);
  deepTabs.add(tabId);

  try {
    await send(tabId, 'Network.enable', {
      maxTotalBufferSize: 64 * 1024 * 1024,
      maxResourceBufferSize: 16 * 1024 * 1024,
    });
    await send(tabId, 'Page.enable', {});
    const tree = await send(tabId, 'Page.getFrameTree', {});
    state.mainFrameId = tree?.frameTree?.frame?.id ?? null;
  } catch (error) {
    await detach(tabId, 'setup-failed');
    return { ok: false, error: describe(error) };
  }

  broadcast({ type: 'deep', tabId, on: true });
  return { ok: true };
}

export async function detach(tabId, reason = 'off') {
  const had = sessions.delete(tabId);
  deepTabs.delete(tabId);
  if (had) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      /* already gone */
    }
  }
  broadcast({ type: 'deep', tabId, on: false, reason });
}

export function isDeep(tabId) {
  return sessions.has(tabId);
}

export async function detachAll(reason) {
  await Promise.all([...sessions.keys()].map((tabId) => detach(tabId, reason)));
}

function send(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function describe(error) {
  const message = error?.message || String(error);
  if (/already attached/i.test(message)) {
    return 'Another debugger is attached — close DevTools on that tab first.';
  }
  if (/cannot access|chrome:\/\//i.test(message)) {
    return 'Chrome does not allow debugging this page.';
  }
  return message;
}

// ------------------------------------------------------------------ bodies

/**
 * The response body exactly as Chrome holds it, with no truncation: the shape
 * the archiver needs. Chrome drops buffered bodies on navigation and under
 * memory pressure, so this fails routinely and callers must cope.
 */
export async function getRawBody(tabId, key) {
  const state = session(tabId);
  if (!state) return { ok: false, error: 'Deep capture is not on for this tab.' };
  const entry = getEntry(tabId, key);
  if (!entry?.cdpId) return { ok: false, error: 'This request was not captured in deep mode.' };
  try {
    const result = await send(tabId, 'Network.getResponseBody', { requestId: entry.cdpId });
    return {
      ok: true,
      body: result?.body ?? '',
      base64Encoded: Boolean(result?.base64Encoded),
    };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

/** The same body, trimmed for the panel's Body tab. */
export async function fetchBody(tabId, key) {
  const raw = await getRawBody(tabId, key);
  if (!raw.ok) return { error: raw.error };
  if (raw.base64Encoded) {
    return {
      base64: true,
      bytes: base64Bytes(raw.body),
      body: raw.body.slice(0, 2048),
    };
  }
  return {
    body: raw.body.slice(0, MAX_BODY_CHARS),
    truncated: raw.body.length > MAX_BODY_CHARS,
  };
}

/** Decoded length of a base64 string, without decoding it. */
export function base64Bytes(text) {
  if (!text) return 0;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

// ------------------------------------------------------------------ events

export function installDeepCollector() {
  chrome.debugger.onEvent.addListener(onEvent);
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId !== undefined && sessions.has(source.tabId)) {
      sessions.delete(source.tabId);
      deepTabs.delete(source.tabId);
      broadcast({ type: 'deep', tabId: source.tabId, on: false, reason });
    }
  });
}

function onEvent(source, method, params) {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const state = session(tabId);
  if (!state || !settings.recording) return;

  switch (method) {
    case 'Network.requestWillBeSent':
      onRequest(tabId, state, params);
      break;
    case 'Network.requestWillBeSentExtraInfo':
      onExtra(tabId, state, params, 'request');
      break;
    case 'Network.responseReceived':
      onResponse(tabId, state, params);
      break;
    case 'Network.responseReceivedExtraInfo':
      onExtra(tabId, state, params, 'response');
      break;
    case 'Network.loadingFinished':
      onFinished(tabId, state, params);
      break;
    case 'Network.loadingFailed':
      onFailed(tabId, state, params);
      break;
    case 'Network.webSocketCreated':
      onSocketCreated(tabId, state, params);
      break;
    case 'Network.webSocketHandshakeResponseReceived':
      onSocketHandshake(tabId, state, params);
      break;
    case 'Network.webSocketFrameSent':
      onFrame(tabId, state, params, 'out');
      break;
    case 'Network.webSocketFrameReceived':
      onFrame(tabId, state, params, 'in');
      break;
    case 'Network.webSocketClosed':
      onSocketClosed(tabId, state, params);
      break;
    default:
      break;
  }
}

function current(tabId, state, cdpId) {
  return getEntry(tabId, state.keys.get(cdpId));
}

function wallMs(state, key, monotonic) {
  const start = state.starts.get(key);
  if (!start || monotonic === undefined) return undefined;
  return start.wallMs + (monotonic - start.monotonic) * 1000;
}

function onRequest(tabId, state, params) {
  const { requestId, request, redirectResponse } = params;

  if (redirectResponse) {
    // Same CDP requestId continues through a redirect; close the hop we were on.
    const previous = current(tabId, state, requestId);
    if (previous) {
      previous.state = 'done';
      previous.status = redirectResponse.status;
      previous.statusLine = `${redirectResponse.status} ${redirectResponse.statusText}`;
      previous.resHeaders = toHeaderArray(redirectResponse.headers);
      previous.redirectedTo = request.url;
      previous.transferSize = redirectResponse.encodedDataLength;
      previous.tEnd = params.wallTime ? params.wallTime * 1000 : previous.tEnd;
      markDirty(tabId, previous.key);
    }
    state.hops.set(requestId, (state.hops.get(requestId) ?? 0) + 1);
  } else {
    state.hops.set(requestId, 0);
    // In CDP a main-frame navigation is the request whose id equals its loader id.
    const isNavigation =
      params.type === 'Document' &&
      params.loaderId === requestId &&
      (state.mainFrameId === null || params.frameId === state.mainFrameId);
    if (isNavigation && !settings.preserveLog) {
      clearLog(tabId);
      state.keys.clear();
      state.starts.clear();
      state.pendingExtra.clear();
    }
  }

  const key = `d${state.seq}:${requestId}:${state.hops.get(requestId)}`;
  state.keys.set(requestId, key);
  state.starts.set(key, {
    wallMs: (params.wallTime ?? Date.now() / 1000) * 1000,
    monotonic: params.timestamp,
  });

  const entry = addEntry(tabId, {
    key,
    deep: true,
    cdpId: requestId,
    tabId,
    frameId: params.frameId,
    url: request.url,
    method: request.method,
    type: params.type || 'Other',
    kind: kindForCdp(params.type),
    initiator: params.initiator?.url || params.initiator?.type,
    startTime: (params.wallTime ?? Date.now() / 1000) * 1000,
    state: 'pending',
    reqHeaders: toHeaderArray(request.headers),
    requestBody: request.hasPostData
      ? { kind: 'raw', text: (request.postData || '<not captured>').slice(0, 8192) }
      : undefined,
    redirectedFrom: redirectResponse?.url,
  });

  const buffered = state.pendingExtra.get(requestId);
  if (buffered) {
    state.pendingExtra.delete(requestId);
    for (const [which, extra] of buffered) applyExtra(entry, which, extra);
    markDirty(tabId, entry.key);
  }
}

// The *ExtraInfo events carry the real on-the-wire headers, and can arrive
// before the request they belong to.
function onExtra(tabId, state, params, which) {
  const entry = current(tabId, state, params.requestId);
  if (!entry) {
    const list = state.pendingExtra.get(params.requestId) || [];
    list.push([which, params]);
    state.pendingExtra.set(params.requestId, list);
    return;
  }
  applyExtra(entry, which, params);
  markDirty(tabId, entry.key);
}

function applyExtra(entry, which, params) {
  const headers = toHeaderArray(params.headers);
  if (!headers?.length) return;
  if (which === 'request') entry.reqHeaders = headers;
  else {
    entry.resHeaders = headers;
    if (params.statusCode !== undefined) entry.status = params.statusCode;
  }
}

function onResponse(tabId, state, params) {
  const entry = current(tabId, state, params.requestId);
  if (!entry) return;
  const response = params.response;
  entry.status = response.status;
  entry.statusLine = `${response.status} ${response.statusText}`.trim();
  entry.mimeType = response.mimeType;
  entry.protocol = response.protocol;
  entry.ip = response.remoteIPAddress;
  entry.remotePort = response.remotePort;
  entry.fromCache = response.fromDiskCache || response.fromPrefetchCache || false;
  entry.fromServiceWorker = response.fromServiceWorker || false;
  entry.connectionReused = response.connectionReused;
  entry.securityState = response.securityDetails
    ? `${response.securityDetails.protocol} · ${response.securityDetails.keyExchange || ''}`.trim()
    : undefined;
  if (!entry.resHeaders) entry.resHeaders = toHeaderArray(response.headers);
  const declared = Number(headerValue(entry.resHeaders, 'content-length'));
  if (Number.isFinite(declared)) entry.size = declared;
  const total = totalFromContentRange(headerValue(entry.resHeaders, 'content-range'));
  if (total !== undefined) entry.totalBytes = total;
  if (response.timing) {
    entry.cdpTiming = response.timing;
    entry.tFirstByte = wallMs(state, entry.key, params.timestamp);
  }
  markDirty(tabId, entry.key);
  entryStarted(entry);
}

function onFinished(tabId, state, params) {
  const entry = current(tabId, state, params.requestId);
  state.keys.delete(params.requestId);
  if (!entry) return;
  entry.state = 'done';
  entry.transferSize = params.encodedDataLength;
  entry.tEnd = wallMs(state, entry.key, params.timestamp);
  if (entry.cdpTiming) {
    entry.endOffset = (params.timestamp - entry.cdpTiming.requestTime) * 1000;
  }
  entry.hasBody = entry.kind !== 'ws';
  markDirty(tabId, entry.key);
  entryDone(entry);
}

function onFailed(tabId, state, params) {
  const entry = current(tabId, state, params.requestId);
  state.keys.delete(params.requestId);
  if (!entry) return;
  entry.state = 'error';
  entry.error = params.blockedReason
    ? `blocked: ${params.blockedReason}`
    : params.canceled
      ? 'canceled'
      : params.errorText || 'failed';
  entry.tEnd = wallMs(state, entry.key, params.timestamp);
  markDirty(tabId, entry.key);
}

// ------------------------------------------------------------------ sockets

function onSocketCreated(tabId, state, params) {
  const key = `d${state.seq}:${params.requestId}:ws`;
  state.keys.set(params.requestId, key);
  state.starts.set(key, { wallMs: Date.now(), monotonic: undefined });
  addEntry(tabId, {
    key,
    deep: true,
    cdpId: params.requestId,
    tabId,
    url: params.url,
    method: 'GET',
    type: 'WebSocket',
    kind: 'ws',
    initiator: params.initiator?.url || params.initiator?.type,
    startTime: Date.now(),
    state: 'pending',
    frames: [],
  });
}

function onSocketHandshake(tabId, state, params) {
  const entry = current(tabId, state, params.requestId);
  if (!entry) return;
  entry.status = params.response.status;
  entry.statusLine = `${params.response.status} ${params.response.statusText}`.trim();
  entry.resHeaders = toHeaderArray(params.response.headers);
  if (params.response.requestHeaders) {
    entry.reqHeaders = toHeaderArray(params.response.requestHeaders);
  }
  markDirty(tabId, entry.key);
}

function onFrame(tabId, state, params, direction) {
  const entry = current(tabId, state, params.requestId);
  if (!entry) return;
  if (!entry.frames) entry.frames = [];
  const payload = params.response?.payloadData ?? '';
  entry.frames.push({
    dir: direction,
    opcode: params.response?.opcode,
    at: Date.now(),
    text: typeof payload === 'string' ? payload.slice(0, 4096) : '<binary>',
  });
  if (entry.frames.length > MAX_FRAMES) entry.frames.splice(0, entry.frames.length - MAX_FRAMES);
  entry.frameCount = (entry.frameCount || 0) + 1;
  markDirty(tabId, entry.key);
}

function onSocketClosed(tabId, state, params) {
  const entry = current(tabId, state, params.requestId);
  state.keys.delete(params.requestId);
  if (!entry) return;
  entry.state = 'done';
  entry.tEnd = Date.now();
  markDirty(tabId, entry.key);
}

// ------------------------------------------------------------------ helpers

function toHeaderArray(headers) {
  if (!headers) return undefined;
  const out = [];
  for (const [name, value] of Object.entries(headers)) {
    // CDP folds repeated headers into one value separated by newlines.
    for (const part of String(value).split('\n')) out.push({ name, value: part });
  }
  return out;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === wanted) return header.value;
  }
  return undefined;
}
