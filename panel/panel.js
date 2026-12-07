import { KINDS } from '../src/kinds.js';
import {
  applyArchiveState,
  applyStoredSettings,
  initArchiveView,
  pushArchiveEvent,
} from './archive.js';

// ------------------------------------------------------------------ elements

const el = {
  record: document.getElementById('record'),
  clear: document.getElementById('clear'),
  lock: document.getElementById('lock'),
  deep: document.getElementById('deep'),
  archiveBody: document.getElementById('archive-body'),
  rail: document.getElementById('rail'),
  railStrip: document.getElementById('rail-strip'),
  railStripText: document.getElementById('rail-strip-text'),
  railDot: document.getElementById('rail-dot'),
  export: document.getElementById('export'),
  query: document.getElementById('query'),
  chips: document.getElementById('chips'),
  summary: document.getElementById('summary'),
  target: document.getElementById('target'),
  list: document.getElementById('list'),
  empty: document.getElementById('empty'),
  detail: document.getElementById('detail'),
  detailBack: document.getElementById('detail-back'),
  detailTabs: document.getElementById('detail-tabs'),
  detailBody: document.getElementById('detail-body'),
  copyUrl: document.getElementById('copy-url'),
  copyCurl: document.getElementById('copy-curl'),
  toast: document.getElementById('toast'),
};

// ------------------------------------------------------------------ state

/** @type {Map<string, object>} */
const entries = new Map();
/** @type {Map<string, HTMLElement>} */
const rows = new Map();

let tabId = null;
let followActiveTab = true;
let settings = { recording: true, preserveLog: false };

const activeKinds = new Set(); // empty means every kind
let query = '';
let predicates = [];

let selectedKey = null;
let detailTab = 'general';
let deepOn = false;

/** entry key -> { state, body, error, truncated, base64, bytes } */
const bodyCache = new Map();

// ------------------------------------------------------------------ port

let port = null;

function connect() {
  port = chrome.runtime.connect({ name: 'network-rail' });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    // The worker was evicted or reloaded; reattach and pull a fresh snapshot.
    setTimeout(() => {
      connect();
      if (tabId !== null) port.postMessage({ type: 'subscribe', tabId });
    }, 300);
  });
}

function onMessage(msg) {
  if (msg.type === 'settings') {
    settings = msg.settings;
    syncSettingsUi();
    return;
  }

  if (msg.type === 'archiveState') {
    applyArchiveState(msg);
    return;
  }

  if (msg.type === 'archive') {
    pushArchiveEvent(msg.event, msg.totals);
    return;
  }
  if (msg.tabId !== tabId) return;

  if (msg.type === 'deep') {
    setDeepState(Boolean(msg.on));
    if (!msg.on && msg.reason && msg.reason !== 'off' && msg.reason !== 'panel-closed') {
      toast(`Deep capture stopped (${msg.reason})`);
    }
    return;
  }

  if (msg.type === 'deepResult') {
    if (msg.ok) {
      setDeepState(true);
      toast('Deep capture on — reload the page to catch its full load');
    } else {
      setDeepState(false);
      toast(msg.error || 'Could not attach');
    }
    return;
  }

  if (msg.type === 'body') {
    bodyCache.set(msg.key, {
      state: msg.error ? 'error' : 'ok',
      body: msg.body,
      error: msg.error,
      truncated: msg.truncated,
      base64: msg.base64,
      bytes: msg.bytes,
    });
    if (msg.key === selectedKey && detailTab === 'body') renderDetail();
    return;
  }

  if (msg.type === 'snapshot') {
    setDeepState(Boolean(msg.deep));
    entries.clear();
    rows.clear();
    bodyCache.clear();
    el.list.replaceChildren(el.empty);
    for (const entry of msg.entries) upsert(entry);
    refreshChrome();
  } else if (msg.type === 'patch') {
    const atBottom = isAtBottom();
    for (const entry of msg.entries) upsert(entry);
    refreshChrome();
    if (atBottom) el.list.scrollTop = el.list.scrollHeight;
  } else if (msg.type === 'cleared') {
    entries.clear();
    rows.clear();
    bodyCache.clear();
    el.list.replaceChildren(el.empty);
    closeDetail();
    refreshChrome();
  }
}

// ------------------------------------------------------------------ tab target

async function resolveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  setTab(tab.id, tab);
}

function setTab(id, tab) {
  if (id === tabId) {
    paintTarget(tab);
    return;
  }
  tabId = id;
  deepOn = false;
  bodyCache.clear();
  entries.clear();
  rows.clear();
  el.list.replaceChildren(el.empty);
  closeDetail();
  paintTarget(tab);
  if (port) port.postMessage({ type: 'subscribe', tabId });
  refreshChrome();
}

function paintTarget(tab) {
  if (!tab) {
    el.target.textContent = `tab ${tabId}`;
    return;
  }
  let host = '';
  try {
    host = new URL(tab.url).host;
  } catch {
    host = tab.url || '';
  }
  const marks = `${followActiveTab ? '' : '🔒 '}${deepOn ? '🔬 ' : ''}`;
  el.target.textContent = `${marks}${host} — ${tab.title || ''}`;
  el.target.title = tab.url || '';
}

chrome.tabs.onActivated.addListener(async ({ tabId: id }) => {
  if (!followActiveTab) return;
  const tab = await chrome.tabs.get(id).catch(() => null);
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && active.id === id) setTab(id, tab);
});

chrome.tabs.onUpdated.addListener((id, _info, tab) => {
  if (id === tabId) paintTarget(tab);
});

// ------------------------------------------------------------------ rows

function upsert(entry) {
  const existed = entries.has(entry.key);
  entries.set(entry.key, entry);
  let row = rows.get(entry.key);
  if (!row) {
    row = buildRow(entry);
    rows.set(entry.key, row);
    el.list.appendChild(row);
  }
  paintRow(row, entry);
  row.hidden = !matches(entry);
  if (!existed && el.empty.isConnected) el.empty.remove();
  if (entry.key === selectedKey) renderDetail();
}

function buildRow(entry) {
  const row = document.createElement('button');
  row.className = 'row';
  row.type = 'button';
  row.dataset.key = entry.key;
  row.innerHTML =
    '<span class="row-top"><span class="status"></span>' +
    '<span class="name"><span></span></span></span>' +
    '<span class="row-meta"><span class="method"></span><span class="kind"></span>' +
    '<span class="size"></span>' +
    '<span class="time"></span><span class="host"></span></span>';
  row.addEventListener('click', () => openDetail(entry.key));
  return row;
}

function paintRow(row, entry) {
  const status = row.querySelector('.status');
  status.textContent = statusText(entry);
  status.className = `status ${statusClass(entry)}`;

  row.querySelector('.name > span').textContent = displayName(entry);
  row.querySelector('.method').textContent =
    entry.method && entry.method !== 'GET' ? entry.method : '';
  row.querySelector('.kind').textContent = entry.kind;
  row.querySelector('.size').textContent = formatSize(entry);
  row.querySelector('.time').textContent = formatDuration(entry);

  const host = row.querySelector('.host');
  host.textContent = hostOf(entry.url);
  row.title = `${entry.method} ${entry.url}`;
}

function statusText(entry) {
  if (entry.state === 'error') return 'err';
  if (entry.state === 'pending') return '···';
  if (entry.fromCache && !entry.status) return 'cache';
  return String(entry.status ?? '—');
}

function statusClass(entry) {
  if (entry.state === 'error') return 's-bad';
  if (entry.state === 'pending') return 's-pending';
  if (entry.fromCache) return 's-cache';
  const s = entry.status ?? 0;
  if (s >= 400) return 's-bad';
  if (s >= 300) return 's-redirect';
  return '';
}

function displayName(entry) {
  try {
    const url = new URL(entry.url);
    if (url.protocol === 'data:') return 'data:…';
    return (url.pathname === '/' ? '/' : url.pathname) + url.search;
  } catch {
    return entry.url;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function formatSize(entry) {
  // Deep capture knows what actually crossed the wire; webRequest only has the
  // Content-Length the server declared.
  const n = entry.transferSize ?? entry.size;
  if (entry.fromCache && !n) return '(cache)';
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  return bytes(n);
}

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function durationMs(entry) {
  if (entry.tEnd === undefined) return undefined;
  return entry.tEnd - entry.startTime;
}

function formatDuration(entry) {
  const ms = durationMs(entry);
  if (ms === undefined) return '…';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

// ------------------------------------------------------------------ filtering

el.query.addEventListener('input', () => {
  query = el.query.value;
  predicates = parseQuery(query);
  applyFilter();
});

function parseQuery(text) {
  const out = [];
  for (const raw of text.trim().split(/\s+/)) {
    if (!raw) continue;
    const negate = raw.startsWith('-') && raw.length > 1;
    const token = negate ? raw.slice(1) : raw;
    const match = /^(status|method|domain|host|mime|type|kind|scheme):(.*)$/i.exec(token);
    let test;
    if (match) {
      const [, key, valueRaw] = match;
      const value = valueRaw.toLowerCase();
      test = buildFieldTest(key.toLowerCase(), value);
    } else {
      const needle = token.toLowerCase();
      test = (entry) => entry.url.toLowerCase().includes(needle);
    }
    out.push(negate ? (entry) => !test(entry) : test);
  }
  return out;
}

function buildFieldTest(key, value) {
  switch (key) {
    case 'status':
      if (/^\dxx$/.test(value)) {
        const bucket = Number(value[0]);
        return (e) => Math.floor((e.status ?? 0) / 100) === bucket;
      }
      return (e) => String(e.status ?? '') === value;
    case 'method':
      return (e) => (e.method || '').toLowerCase() === value;
    case 'domain':
    case 'host':
      return (e) => hostOf(e.url).toLowerCase().includes(value);
    case 'mime':
      return (e) => (e.mimeType || '').toLowerCase().includes(value);
    case 'type':
      return (e) => (e.type || '').toLowerCase().includes(value);
    case 'kind':
      return (e) => e.kind === value;
    case 'scheme':
      return (e) => e.url.toLowerCase().startsWith(`${value}:`);
    default:
      return () => true;
  }
}

function matches(entry) {
  if (activeKinds.size && !activeKinds.has(entry.kind)) return false;
  for (const test of predicates) {
    if (!test(entry)) return false;
  }
  return true;
}

function applyFilter() {
  for (const [key, row] of rows) {
    const entry = entries.get(key);
    row.hidden = !entry || !matches(entry);
  }
  refreshChrome();
}

// ------------------------------------------------------------------ chips

function buildChips() {
  const all = chip('all', 'All');
  all.setAttribute('aria-pressed', 'true');
  el.chips.appendChild(all);
  for (const { id, label } of KINDS) el.chips.appendChild(chip(id, label));
}

function chip(id, label) {
  const button = document.createElement('button');
  button.className = 'chip';
  button.type = 'button';
  button.dataset.kind = id;
  button.setAttribute('aria-pressed', 'false');
  button.innerHTML = `${label}<span class="count"></span>`;
  button.addEventListener('click', (event) => {
    if (id === 'all') {
      activeKinds.clear();
    } else if (event.metaKey || event.ctrlKey) {
      // Modifier-click builds a multi-type selection, as in DevTools.
      activeKinds.has(id) ? activeKinds.delete(id) : activeKinds.add(id);
    } else if (activeKinds.size === 1 && activeKinds.has(id)) {
      activeKinds.clear();
    } else {
      activeKinds.clear();
      activeKinds.add(id);
    }
    applyFilter();
  });
  return button;
}

function refreshChrome() {
  const counts = new Map();
  let shown = 0;
  let total = 0;
  let finish = 0;
  let start = Infinity;

  for (const entry of entries.values()) {
    counts.set(entry.kind, (counts.get(entry.kind) || 0) + 1);
    if (matches(entry)) {
      shown += 1;
      const n = entry.transferSize ?? entry.size;
      if (typeof n === 'number' && !entry.fromCache) total += n;
      if (entry.startTime < start) start = entry.startTime;
      if (entry.tEnd) finish = Math.max(finish, entry.tEnd);
    }
  }

  for (const button of el.chips.children) {
    const kind = button.dataset.kind;
    const count = kind === 'all' ? entries.size : counts.get(kind) || 0;
    button.querySelector('.count').textContent = count ? count : '';
    const on = kind === 'all' ? activeKinds.size === 0 : activeKinds.has(kind);
    button.setAttribute('aria-pressed', String(on));
  }

  const parts = [`${shown} / ${entries.size} requests`];
  if (total) parts.push(`${bytes(total)} ${deepOn ? 'transferred' : 'declared'}`);
  if (finish && start !== Infinity) parts.push(`${((finish - start) / 1000).toFixed(2)} s span`);
  el.summary.textContent = parts.join('  ·  ');
  paintStrip(shown, entries.size);

  el.empty.hidden = entries.size > 0;
  if (!entries.size && !el.empty.isConnected) el.list.appendChild(el.empty);
}

function isAtBottom() {
  return el.list.scrollHeight - el.list.scrollTop - el.list.clientHeight < 24;
}

// ------------------------------------------------------------------ detail

const DETAIL_TABS = [
  { id: 'general', label: 'General' },
  { id: 'request', label: 'Request' },
  { id: 'response', label: 'Response' },
  { id: 'body', label: 'Body' },
  { id: 'timing', label: 'Timing' },
];

function buildDetailTabs() {
  for (const { id, label } of DETAIL_TABS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.tab = id;
    button.setAttribute('aria-selected', String(id === detailTab));
    button.addEventListener('click', () => {
      detailTab = id;
      for (const sibling of el.detailTabs.children) {
        sibling.setAttribute('aria-selected', String(sibling.dataset.tab === id));
      }
      renderDetail();
    });
    el.detailTabs.appendChild(button);
  }
}

function openDetail(key) {
  selectedKey = key;
  for (const [rowKey, row] of rows) row.classList.toggle('is-selected', rowKey === key);
  el.detail.hidden = false;
  renderDetail();
}

function closeDetail() {
  selectedKey = null;
  el.detail.hidden = true;
  for (const row of rows.values()) row.classList.remove('is-selected');
}

el.detailBack.addEventListener('click', closeDetail);

// ------------------------------------------------------------------ the rail
//
// The rail is a drawer. Rows are still built while it is closed -- that costs
// little and means opening it shows the whole load, not just what arrived
// after the click.

function railOpen() {
  return !el.rail.hidden;
}

function setRail(open) {
  el.rail.hidden = !open;
  el.railStrip.setAttribute('aria-expanded', String(open));
  if (!open) closeDetail();
  else el.list.scrollTop = el.list.scrollHeight;
}

el.railStrip.addEventListener('click', () => setRail(!railOpen()));

/** The one line of the rail that shows while it is shut. */
function paintStrip(shown, total) {
  const parts = [];
  if (!total) parts.push('No requests yet');
  else if (shown === total) parts.push(`${total} request${total === 1 ? '' : 's'}`);
  else parts.push(`${shown} of ${total} requests`);
  if (deepOn) parts.push('deep');
  el.railStripText.textContent = parts.join('  ·  ');
  el.railDot.hidden = !deepOn;
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!el.detail.hidden) closeDetail();
  else if (railOpen()) setRail(false);
});

function renderDetail() {
  const entry = entries.get(selectedKey);
  if (!entry) return;
  const body = el.detailBody;
  body.replaceChildren();

  if (detailTab === 'general') {
    body.append(heading('Overview'));
    const pairs = [
      ['URL', entry.url],
      ['Method', entry.method],
      ['Status', entry.statusLine || statusText(entry)],
      ['Type', `${entry.kind} (${entry.type})`],
      ['MIME', entry.mimeType || '—'],
    ];
    if (entry.protocol) pairs.push(['Protocol', entry.protocol]);
    pairs.push(['Remote', entry.ip ? `${entry.ip}${entry.remotePort ? `:${entry.remotePort}` : ''}` : '—']);
    if (entry.securityState) pairs.push(['TLS', entry.securityState]);
    if (entry.connectionReused !== undefined) {
      pairs.push(['Connection', entry.connectionReused ? 'reused' : 'new']);
    }
    pairs.push(['From cache', entry.fromCache ? 'yes' : 'no']);
    if (entry.fromServiceWorker) pairs.push(['Served by', 'service worker']);
    if (entry.transferSize !== undefined) pairs.push(['Transferred', bytes(entry.transferSize)]);
    pairs.push([entry.transferSize !== undefined ? 'Declared' : 'Size', entry.size !== undefined ? bytes(entry.size) : '—']);
    pairs.push(
      ['Duration', formatDuration(entry)],
      ['Started', new Date(entry.startTime).toLocaleTimeString()],
      ['Initiator', entry.initiator || '—'],
      ['Frame', entry.frameId === 0 || entry.frameId === undefined ? 'top' : `sub-frame ${entry.frameId}`],
      ['Capture', entry.deep ? 'deep (debugger)' : 'webRequest'],
    );
    body.append(kv(pairs));
    if (entry.error) {
      body.append(heading('Error'), blob(entry.error));
    }
    if (entry.redirectedFrom) {
      body.append(heading('Redirected from'), blob(entry.redirectedFrom));
    }
    if (entry.redirectedTo) {
      body.append(heading('Redirected to'), blob(entry.redirectedTo));
    }
  }

  if (detailTab === 'request') {
    const params = queryParams(entry.url);
    if (params.length) body.append(heading('Query string'), kv(params));
    body.append(heading('Request headers'));
    body.append(
      entry.reqHeaders?.length
        ? kv(entry.reqHeaders.map((h) => [h.name, h.value]))
        : note('Not captured. Headers arrive with onSendHeaders; cached requests may skip it.'),
    );
    if (entry.requestBody) {
      body.append(heading('Payload'));
      if (entry.requestBody.formData) {
        body.append(kv(Object.entries(entry.requestBody.formData)));
      } else {
        body.append(blob(entry.requestBody.text || '—'));
      }
    }
  }

  if (detailTab === 'response') {
    body.append(heading('Response headers'));
    body.append(
      entry.resHeaders?.length
        ? kv(entry.resHeaders.map((h) => [h.name, h.value]))
        : note('No response headers yet.'),
    );
  }

  if (detailTab === 'body') {
    renderBody(body, entry);
  }

  if (detailTab === 'timing') {
    body.append(heading(entry.cdpTiming ? 'Timing (full)' : 'Timing'), timing(entry));
  }
}

function heading(text) {
  const h = document.createElement('h3');
  h.textContent = text;
  return h;
}

function kv(pairs) {
  const dl = document.createElement('dl');
  dl.className = 'kv';
  for (const [key, value] of pairs) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    dt.title = key;
    const dd = document.createElement('dd');
    dd.textContent = value === undefined || value === '' ? '—' : String(value);
    dl.append(dt, dd);
  }
  return dl;
}

function blob(text) {
  const pre = document.createElement('pre');
  pre.className = 'blob';
  pre.textContent = text;
  return pre;
}

function note(text) {
  const p = document.createElement('p');
  p.className = 'note';
  p.textContent = text;
  return p;
}

function queryParams(url) {
  try {
    return [...new URL(url).searchParams.entries()];
  } catch {
    return [];
  }
}

// Phases as [label, startMs, endMs], measured from the request's own start.
// Deep capture hands us the protocol's full ResourceTiming; webRequest only
// gives us the three event timestamps it fires.
function timingPhases(entry) {
  const t = entry.cdpTiming;
  if (t) {
    const at = (v) => (v === undefined || v === null || v < 0 ? undefined : v);
    const phases = [];
    const add = (label, from, to) => {
      const a = at(from);
      const b = at(to);
      if (a !== undefined && b !== undefined && b > a) phases.push([label, a, b]);
    };
    const firstActive =
      [at(t.dnsStart), at(t.connectStart), at(t.sendStart)].find((v) => v !== undefined) ?? 0;
    const headersEnd = at(t.receiveHeadersEnd);
    const end = entry.endOffset ?? headersEnd ?? firstActive;

    if (firstActive > 0) phases.push(['Stalled', 0, firstActive]);
    add('DNS', t.dnsStart, t.dnsEnd);
    add('Connect', t.connectStart, t.connectEnd);
    add('TLS', t.sslStart, t.sslEnd);
    add('Send', t.sendStart, t.sendEnd);
    add('Wait', t.sendEnd, t.receiveHeadersEnd);
    add('Download', t.receiveHeadersEnd, end);
    return { phases, total: end };
  }

  const rel = (v) => (v === undefined ? undefined : v - entry.startTime);
  const phases = [];
  const sent = rel(entry.tSent);
  const firstByte = rel(entry.tFirstByte);
  const done = rel(entry.tEnd);
  if (sent !== undefined && sent > 0) phases.push(['Stalled', 0, sent]);
  if (sent !== undefined && firstByte !== undefined) phases.push(['Waiting', sent, firstByte]);
  if (firstByte !== undefined && done !== undefined) phases.push(['Download', firstByte, done]);
  return { phases, total: done };
}

function timing(entry) {
  const { phases, total } = timingPhases(entry);
  const scale = total && total > 0 ? total : 1;

  const wrap = document.createElement('div');
  wrap.className = 'timing';
  for (const [label, from, to] of phases) {
    const ms = to - from;
    wrap.append(
      span('lbl', label),
      track((from / scale) * 100, (ms / scale) * 100),
      span('num', ms < 1 ? '<1 ms' : `${Math.round(ms)} ms`),
    );
  }
  wrap.append(
    span('lbl', 'Total'),
    track(0, 100),
    span('num', total === undefined ? 'pending' : formatDuration(entry)),
  );

  const out = document.createDocumentFragment();
  out.append(wrap);
  if (!phases.length) {
    out.append(note('No phase timings — the request was served from cache or is still in flight.'));
  }
  if (!entry.cdpTiming && entry.state === 'done') {
    out.append(
      note('Turn on Deep capture for the DNS, connect and TLS breakdown.'),
    );
  }
  return out;
}

// ------------------------------------------------------------------ body pane

function renderBody(container, entry) {
  if (entry.kind === 'ws') {
    const frames = entry.frames || [];
    container.append(heading(`WebSocket frames (${entry.frameCount ?? frames.length})`));
    if (!frames.length) {
      container.append(
        note(
          entry.deep
            ? 'No frames yet.'
            : 'Frames are only visible in Deep capture; webRequest sees the handshake alone.',
        ),
      );
      return;
    }
    const list = document.createElement('div');
    list.className = 'frames';
    for (const frame of frames.slice().reverse()) {
      const row = document.createElement('div');
      row.className = `frame ${frame.dir === 'out' ? 'is-out' : 'is-in'}`;
      row.append(span('arrow', frame.dir === 'out' ? '↑' : '↓'), blob(frame.text));
      list.append(row);
    }
    container.append(list);
    return;
  }

  if (!entry.deep) {
    container.append(
      heading('Response body'),
      note(
        'Chrome exposes response bodies only through the DevTools protocol. Turn on ' +
          'Deep capture for this tab and reload to read them.',
      ),
    );
    return;
  }

  const cached = bodyCache.get(entry.key);
  if (!cached) {
    bodyCache.set(entry.key, { state: 'loading' });
    port?.postMessage({ type: 'getBody', tabId, key: entry.key });
    container.append(heading('Response body'), note('Loading…'));
    return;
  }

  container.append(heading('Response body'));
  if (cached.state === 'loading') {
    container.append(note('Loading…'));
    return;
  }
  if (cached.state === 'error') {
    container.append(note(cached.error));
    return;
  }
  if (cached.base64) {
    container.append(note(`Binary, ${bytes(cached.bytes || 0)}. Not shown.`));
    return;
  }
  container.append(blob(prettify(cached.body, entry.mimeType)));
  if (cached.truncated) container.append(note('Truncated at 512 kB.'));
}

function prettify(text, mimeType) {
  if (!text) return '(empty)';
  if (!/json/i.test(mimeType || '')) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function span(className, text) {
  const s = document.createElement('span');
  s.className = className;
  s.textContent = text;
  return s;
}

function track(offsetPercent, widthPercent) {
  const outer = document.createElement('span');
  outer.className = 'track';
  const inner = document.createElement('span');
  inner.className = 'fill';
  inner.style.marginLeft = `${Math.max(0, Math.min(99, offsetPercent))}%`;
  inner.style.width = `${Math.max(1, Math.min(100 - offsetPercent, widthPercent))}%`;
  outer.appendChild(inner);
  return outer;
}

// ------------------------------------------------------------------ copying

function toCurl(entry) {
  const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
  const parts = [`curl ${quote(entry.url)}`];
  if (entry.method && entry.method !== 'GET') parts.push(`-X ${entry.method}`);
  for (const header of entry.reqHeaders || []) {
    if (header.name.startsWith(':')) continue;
    parts.push(`-H ${quote(`${header.name}: ${header.value}`)}`);
  }
  const bodyEntry = entry.requestBody;
  if (bodyEntry?.formData) {
    for (const [key, value] of Object.entries(bodyEntry.formData)) {
      parts.push(`--data-urlencode ${quote(`${key}=${value}`)}`);
    }
  } else if (bodyEntry?.text) {
    parts.push(`--data-raw ${quote(bodyEntry.text)}`);
  }
  return parts.join(' \\\n  ');
}

async function copy(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label} copied`);
  } catch {
    toast('Could not reach the clipboard');
  }
}

let toastTimer = null;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 1600);
}

el.copyUrl.addEventListener('click', () => {
  const entry = entries.get(selectedKey);
  if (entry) copy(entry.url, 'URL');
});

el.copyCurl.addEventListener('click', () => {
  const entry = entries.get(selectedKey);
  if (entry) copy(toCurl(entry), 'curl');
});

el.export.addEventListener('click', () => {
  const visible = [...entries.values()].filter(matches);
  copy(JSON.stringify(visible, null, 2), `${visible.length} requests`);
});

// ------------------------------------------------------------------ toolbar

el.record.addEventListener('click', () => {
  port?.postMessage({ type: 'setSettings', settings: { recording: !settings.recording } });
});

el.clear.addEventListener('click', () => {
  if (tabId !== null) port?.postMessage({ type: 'clear', tabId });
});

el.deep.addEventListener('click', () => {
  if (tabId === null) return;
  if (deepOn) {
    port?.postMessage({ type: 'deepOff', tabId });
  } else {
    el.deep.textContent = 'Deep…';
    port?.postMessage({ type: 'deepOn', tabId });
  }
});

async function setDeepState(on) {
  deepOn = on;
  el.deep.setAttribute('aria-pressed', String(on));
  el.deep.textContent = 'Deep';
  if (!on) bodyCache.clear();
  refreshChrome(); // the summary reports transferred vs declared bytes
  const tab = tabId === null ? null : await chrome.tabs.get(tabId).catch(() => null);
  paintTarget(tab);
}

el.lock.addEventListener('click', async () => {
  followActiveTab = !followActiveTab;
  el.lock.setAttribute('aria-pressed', String(!followActiveTab));
  el.lock.textContent = followActiveTab ? 'Follow' : 'Pinned';
  const tab = tabId === null ? null : await chrome.tabs.get(tabId).catch(() => null);
  paintTarget(tab);
  if (followActiveTab) resolveTab();
});

function syncSettingsUi() {
  el.record.setAttribute('aria-pressed', String(settings.recording));
  el.record.title = settings.recording ? 'Pause recording' : 'Resume recording';
  el.record.querySelector('.rec-label').textContent = settings.recording ? 'Rec' : 'Paused';
}

// ------------------------------------------------------------------ start

buildChips();
buildDetailTabs();
syncSettingsUi();
initArchiveView({
  body: el.archiveBody,
  getTabId: () => tabId,
  getTabLabel: () => el.target.textContent.replace(/^[^\w]*/, '').split(' — ')[0] || 'this tab',
  onEnabledChange: () => {},
  onResetSeen: () => {
    port?.postMessage({ type: 'archiveForget' });
    toast('Will archive those URLs again');
  },
  onShowRail: () => setRail(true),
  toast,
});

// The worker may flip archiving off on its own (for example when its tab goes
// away), so follow the stored setting rather than trusting the last click.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.archiveSettings) {
    applyStoredSettings(changes.archiveSettings.newValue);
  }
});

connect();
resolveTab().then(() => {
  if (tabId === null) return;
  port?.postMessage({ type: 'subscribe', tabId });
  port?.postMessage({ type: 'archiveState' });
});
