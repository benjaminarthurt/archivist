// Default collector: non-blocking webRequest observation. Cheap, always on, and
// invisible to the page — but limited to request metadata. See deep.js for the
// DevTools-protocol collector that takes over when a tab opts in.

import { kindFor } from './kinds.js';
import { totalFromContentRange } from './media.js';
import {
  addEntry,
  clearLog,
  deepTabs,
  entryDone,
  entryStarted,
  getEntry,
  markDirty,
  settings,
} from './store.js';

const FILTER = { urls: ['<all_urls>'] };

/** requestId -> redirect hop count, so each hop becomes its own row. */
const hops = new Map();
/** requestId -> key of the entry currently receiving events. */
const liveKey = new Map();

function skip(details) {
  if (!settings.recording) return true;
  if (details.tabId < 0) return true; // service workers, prerenders, this extension
  if (deepTabs.has(details.tabId)) return true; // deep.js owns this tab
  return false;
}

function headerArray(headers) {
  if (!headers) return undefined;
  return headers.map((h) => ({
    name: h.name,
    value: h.value ?? (h.binaryValue ? '<binary>' : ''),
  }));
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === wanted) return h.value;
  }
  return undefined;
}

function summarizeBody(requestBody) {
  if (!requestBody) return undefined;
  if (requestBody.formData) {
    const out = {};
    for (const [key, values] of Object.entries(requestBody.formData)) {
      out[key] = values.join(', ');
    }
    return { kind: 'form', formData: out };
  }
  if (requestBody.raw?.length) {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let text = '';
    let bytes = 0;
    for (const chunk of requestBody.raw) {
      if (chunk.file) return { kind: 'file', text: `<file: ${chunk.file}>` };
      if (chunk.bytes) {
        bytes += chunk.bytes.byteLength;
        if (text.length < 8192) text += decoder.decode(new Uint8Array(chunk.bytes));
      }
    }
    return { kind: 'raw', text: text.slice(0, 8192), bytes };
  }
  if (requestBody.error) return { kind: 'error', text: requestBody.error };
  return undefined;
}

export function installShallowCollector() {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (skip(details)) return;
      if (details.type === 'main_frame' && details.frameId === 0 && !settings.preserveLog) {
        clearLog(details.tabId);
      }
      hops.set(details.requestId, 0);
      const key = `${details.requestId}:0`;
      liveKey.set(details.requestId, key);
      addEntry(details.tabId, {
        key,
        requestId: details.requestId,
        tabId: details.tabId,
        frameId: details.frameId,
        url: details.url,
        method: details.method,
        type: details.type,
        kind: kindFor(details.type),
        initiator: details.initiator,
        documentUrl: details.documentUrl,
        startTime: details.timeStamp,
        state: 'pending',
        requestBody: summarizeBody(details.requestBody),
      });
    },
    FILTER,
    ['requestBody'],
  );

  // extraHeaders surfaces Cookie/Authorization and friends, but is not available
  // everywhere and costs a little throughput. Prefer it, fall back if rejected.
  addWithExtraHeaders(chrome.webRequest.onSendHeaders, onHeadersOut, 'requestHeaders');
  addWithExtraHeaders(chrome.webRequest.onHeadersReceived, onHeadersIn, 'responseHeaders');

  chrome.webRequest.onBeforeRedirect.addListener(onRedirect, FILTER, ['responseHeaders']);
  chrome.webRequest.onCompleted.addListener(onCompleted, FILTER, ['responseHeaders']);
  chrome.webRequest.onErrorOccurred.addListener(onError, FILTER);
}

function addWithExtraHeaders(event, handler, spec) {
  try {
    event.addListener(handler, FILTER, [spec, 'extraHeaders']);
  } catch {
    event.addListener(handler, FILTER, [spec]);
  }
}

function onHeadersOut(details) {
  if (skip(details)) return;
  const entry = getEntry(details.tabId, liveKey.get(details.requestId));
  if (!entry) return;
  entry.reqHeaders = headerArray(details.requestHeaders);
  entry.tSent = details.timeStamp;
  markDirty(details.tabId, entry.key);
}

function onHeadersIn(details) {
  if (skip(details)) return;
  const entry = getEntry(details.tabId, liveKey.get(details.requestId));
  if (!entry) return;
  entry.resHeaders = headerArray(details.responseHeaders);
  entry.statusLine = details.statusLine;
  entry.status = details.statusCode;
  entry.tFirstByte = details.timeStamp;
  const length = headerValue(details.responseHeaders, 'content-length');
  if (length !== undefined) entry.size = Number(length);
  entry.mimeType =
    (headerValue(details.responseHeaders, 'content-type') || '').split(';')[0].trim() || undefined;
  // A range response states the chunk's length in Content-Length; the file's
  // real size is only in Content-Range.
  const total = totalFromContentRange(headerValue(details.responseHeaders, 'content-range'));
  if (total !== undefined) entry.totalBytes = total;
  markDirty(details.tabId, entry.key);
  entryStarted(entry);
}

function onRedirect(details) {
  if (skip(details)) return;
  const entry = getEntry(details.tabId, liveKey.get(details.requestId));
  if (entry) {
    entry.state = 'done';
    entry.status = details.statusCode;
    entry.statusLine = details.statusLine;
    entry.resHeaders = headerArray(details.responseHeaders) || entry.resHeaders;
    entry.tEnd = details.timeStamp;
    entry.redirectedTo = details.redirectUrl;
    entry.fromCache = details.fromCache;
    markDirty(details.tabId, entry.key);
  }
  // Each hop gets its own row, the way the Network tab shows them.
  const hop = (hops.get(details.requestId) ?? 0) + 1;
  hops.set(details.requestId, hop);
  const key = `${details.requestId}:${hop}`;
  liveKey.set(details.requestId, key);
  addEntry(details.tabId, {
    key,
    requestId: details.requestId,
    tabId: details.tabId,
    frameId: details.frameId,
    url: details.redirectUrl,
    // 303 is rewritten to GET by the network stack.
    method: details.statusCode === 303 ? 'GET' : entry?.method || details.method,
    type: details.type,
    kind: kindFor(details.type),
    initiator: details.initiator,
    documentUrl: details.documentUrl,
    startTime: details.timeStamp,
    state: 'pending',
    redirectedFrom: details.url,
  });
}

function onCompleted(details) {
  if (skip(details)) return;
  const entry = getEntry(details.tabId, liveKey.get(details.requestId));
  forget(details.requestId);
  if (!entry) return;
  entry.state = 'done';
  entry.status = details.statusCode;
  entry.statusLine = details.statusLine || entry.statusLine;
  entry.fromCache = details.fromCache;
  entry.ip = details.ip;
  entry.tEnd = details.timeStamp;
  if (details.responseHeaders && !entry.resHeaders) {
    entry.resHeaders = headerArray(details.responseHeaders);
  }
  markDirty(details.tabId, entry.key);
  entryDone(entry);
}

function onError(details) {
  if (skip(details)) return;
  const entry = getEntry(details.tabId, liveKey.get(details.requestId));
  forget(details.requestId);
  if (!entry) return;
  entry.state = 'error';
  entry.error = details.error;
  entry.fromCache = details.fromCache;
  entry.tEnd = details.timeStamp;
  markDirty(details.tabId, entry.key);
}

function forget(requestId) {
  liveKey.delete(requestId);
  hops.delete(requestId);
}
