// The Archive view: the rules that decide what gets written to disk, plus a
// running log of what each one did.
//
// Rules live in chrome.storage.local, which both this panel and the service
// worker read, so edits take effect without a round trip through the port.

import {
  DEFAULT_SETTINGS,
  PRESETS,
  describeRule,
  newRule,
  readRules,
  writeArchiveSettings,
  writeRules,
} from '../src/rules.js';
import { KINDS } from '../src/kinds.js';
import {
  buildManifest,
  clearHistory,
  forgetRecord,
  groupByHost,
  matchRecord,
  readHistory,
} from '../src/history.js';
import { fileUrlFor, manifestPathFor } from '../src/naming.js';
import { compilePattern, splitPatterns } from '../src/blocklist.js';

const SAVE_DEBOUNCE_MS = 400;
/** A pattern of nothing but stars and slashes blocks the whole web. */
const CATCH_ALL = /^[*/]+$/;

let deps = null;
let rules = [];
let settings = { ...DEFAULT_SETTINGS };
let expanded = null;
let totals = { saved: 0, skipped: 0, failed: 0, bytes: 0 };
let activity = [];
let saveTimer = null;

/**
 * 'saved', 'rules' or 'blocked'. Saved first: the panel's job is to show what
 * it kept, and the rules are what you go and change when it kept the wrong
 * thing.
 */
let view = 'saved';
let saved = [];
let savedLoaded = false;
let savedQuery = '';

export function initArchiveView(dependencies) {
  deps = dependencies;
  // The worker writes each saved file straight to storage, so the Saved list
  // follows along without a round trip through the port.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.archiveHistory) return;
    saved = Array.isArray(changes.archiveHistory.newValue) ? changes.archiveHistory.newValue : [];
    savedLoaded = true;
    if (view === 'saved') renderSaved();
  });
  return reload();
}

export async function reload() {
  const got = await readRules();
  rules = got.rules;
  settings = got.settings;
  render();
  return settings;
}

export function archiveEnabled() {
  return Boolean(settings.enabled);
}

/**
 * The worker can switch archiving off on its own -- when the tab it was bound
 * to goes away, for instance -- so the panel follows the stored setting rather
 * than trusting its own last click.
 *
 * Only a change to that flag redraws. Every other field arrives here as the
 * echo of a write this panel just made, and redrawing on those would throw
 * away a half-typed rule name.
 */
export function applyStoredSettings(next) {
  if (!next) return;
  const was = Boolean(settings.enabled);
  settings = { ...DEFAULT_SETTINGS, ...next };
  if (Boolean(settings.enabled) !== was) render();
}

export function applyArchiveState(state) {
  if (state.totals) totals = state.totals;
  if (Array.isArray(state.log)) activity = state.log;
  renderActivity();
}

export function pushArchiveEvent(event, nextTotals) {
  activity.push(event);
  if (activity.length > 60) activity.splice(0, activity.length - 60);
  if (nextTotals) totals = nextTotals;
  // The Blocked tab lists the blocks itself, and renderActivity only knows
  // about the list on the Rules tab, so a new block has to redraw the page.
  if (view === 'blocked') {
    if (event.rule === 'blocklist') render();
    else paintTotals();
    return;
  }
  renderActivity();
}

// ------------------------------------------------------------------ render

function render() {
  const root = deps.body;
  root.replaceChildren();
  root.append(switchRow(), totalsRow(), viewTabs());

  if (view === 'saved') {
    root.append(savedSection());
    paintTotals();
    loadSaved();
    return;
  }

  if (view === 'blocked') {
    root.append(blockedSection());
    paintTotals();
    return;
  }

  root.append(
    destinationRow(),
    manifestRow(),
    eagerRow(),
    rulesSection(),
    activitySection(),
    maintenanceRow(),
  );
  renderActivity();
}

function viewTabs() {
  const nav = el('nav', 'arch-tabs');
  for (const [id, label] of [
    ['saved', 'Saved'],
    ['rules', 'Rules'],
    ['blocked', 'Blocked'],
  ]) {
    const button = el('button', 'arch-tab', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(view === id));
    button.addEventListener('click', () => {
      if (view === id) return;
      view = id;
      render();
    });
    nav.append(button);
  }
  return nav;
}

function showSaved() {
  if (view === 'saved') return;
  view = 'saved';
  render();
}

function switchRow() {
  const wrap = el('div', 'arch-switch');

  const toggle = el('button', 'icon-btn');
  toggle.type = 'button';
  toggle.textContent = settings.enabled ? 'Archiving on' : 'Archiving off';
  toggle.setAttribute('aria-pressed', String(Boolean(settings.enabled)));
  toggle.addEventListener('click', async () => {
    settings.enabled = !settings.enabled;
    // Switching it on binds to whichever tab you are looking at now.
    if (settings.enabled && settings.scope === 'tab') settings.tabId = deps.getTabId();
    await writeArchiveSettings(settings);
    render();
    deps.onEnabledChange(settings.enabled);
    deps.toast(
      settings.enabled
        ? settings.scope === 'tab'
          ? `Archiving ${deps.getTabLabel()}`
          : 'Archiving every tab'
        : 'Archiving off',
    );
  });

  const scope = el('select', 'arch-scope');
  for (const [value, label] of [
    ['tab', 'This tab only'],
    ['all', 'Every tab'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.selected = settings.scope === value;
    scope.append(option);
  }
  scope.addEventListener('change', async () => {
    settings.scope = scope.value;
    if (settings.scope === 'tab') settings.tabId = deps.getTabId();
    await writeArchiveSettings(settings);
    render();
  });

  wrap.append(toggle, scope);
  return wrap;
}

function destinationRow() {
  const wrap = el('div', 'arch-dest');
  wrap.append(el('span', 'arch-dest-lead', 'Downloads /'));

  const folder = document.createElement('input');
  folder.type = 'text';
  folder.value = settings.folder;
  folder.spellcheck = false;
  folder.setAttribute('aria-label', 'Top-level folder inside Downloads');
  folder.addEventListener('input', () => {
    settings.folder = folder.value.trim();
    queueSave(() => writeArchiveSettings(settings));
  });

  wrap.append(folder, el('span', 'arch-dest-tail', '/ host / …'));
  return wrap;
}

function manifestRow() {
  return checkRow(
    'manifest',
    'Keep a manifest in each folder',
    'Rewrites archivist-manifest.json in each host folder as files land, ' +
      'a few seconds after that host goes quiet.',
    true,
  );
}

function eagerRow() {
  return checkRow(
    'eagerMedia',
    'Save video and audio when they start',
    'A video request stays open until playback reaches the end, so normally ' +
      'nothing is saved unless you watch the whole thing. This fetches the ' +
      'file as soon as it starts instead — at the cost of downloading it even ' +
      'if you stop after a second.',
    false,
  );
}

function checkRow(key, label, title, fallback) {
  const row = el('label', 'arch-check');
  row.title = title;

  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = settings[key] ?? fallback;
  box.addEventListener('change', async () => {
    settings[key] = box.checked;
    await writeArchiveSettings(settings);
  });

  row.append(box, el('span', null, label));
  return row;
}

function totalsRow() {
  const row = el('button', 'arch-totals');
  row.type = 'button';
  row.id = 'arch-totals';
  row.title = 'Show the files that were saved';
  row.addEventListener('click', showSaved);
  return row;
}

function paintTotals() {
  const row = document.getElementById('arch-totals');
  if (!row) return;
  const parts = [`${totals.saved} saved`];
  if (totals.bytes) parts.push(humanBytes(totals.bytes));
  if (totals.skipped) parts.push(`${totals.skipped} skipped`);
  if (totals.failed) parts.push(`${totals.failed} failed`);
  // The Saved list counts everything ever kept, so say which number this is.
  parts.push('this session');
  row.textContent = parts.join('  ·  ');
}

// ------------------------------------------------------------------ rules

function rulesSection() {
  const section = document.createDocumentFragment();
  section.append(heading('Rules'));

  if (!rules.length) {
    section.append(
      note('No rules yet. Start from one of these, then adjust it.'),
    );
  }

  const list = el('div', 'arch-rules');
  for (const rule of rules) list.append(ruleCard(rule));
  section.append(list);

  const presets = el('div', 'arch-presets');
  for (const preset of PRESETS) {
    const button = el('button', 'chip');
    button.type = 'button';
    button.textContent = `+ ${preset.label}`;
    button.addEventListener('click', async () => {
      const rule = newRule(preset.rule);
      rules.push(rule);
      expanded = rule.id;
      await writeRules(rules);
      render();
    });
    presets.append(button);
  }
  section.append(presets);
  return section;
}

function ruleCard(rule) {
  const card = el('div', 'arch-rule');
  if (expanded === rule.id) card.classList.add('is-open');

  const head = el('div', 'arch-rule-head');

  const enable = document.createElement('input');
  enable.type = 'checkbox';
  enable.checked = rule.enabled;
  enable.setAttribute('aria-label', `Enable ${rule.name}`);
  enable.addEventListener('change', async () => {
    rule.enabled = enable.checked;
    card.classList.toggle('is-off', !rule.enabled);
    await writeRules(rules);
  });

  const title = el('button', 'arch-rule-title');
  title.type = 'button';
  title.append(el('span', 'arch-rule-name', rule.name));
  title.append(el('span', 'arch-rule-sum', describeRule(rule)));
  title.addEventListener('click', () => {
    expanded = expanded === rule.id ? null : rule.id;
    render();
  });

  const remove = el('button', 'arch-rule-x', '×');
  remove.type = 'button';
  remove.title = `Delete ${rule.name}`;
  remove.addEventListener('click', async () => {
    rules = rules.filter((r) => r.id !== rule.id);
    if (expanded === rule.id) expanded = null;
    await writeRules(rules);
    render();
  });

  head.append(enable, title, remove);
  card.append(head);
  if (!rule.enabled) card.classList.add('is-off');
  if (expanded === rule.id) card.append(ruleForm(rule, card));
  return card;
}

function ruleForm(rule, card) {
  const form = el('div', 'arch-form');
  const refresh = () => {
    card.querySelector('.arch-rule-sum').textContent = describeRule(rule);
    queueSave(() => writeRules(rules));
  };

  form.append(
    field('Name', text(rule.name, (value) => {
      rule.name = value;
      card.querySelector('.arch-rule-name').textContent = value || 'Untitled';
      refresh();
    })),
  );

  form.append(label('Types'), kindChips(rule, refresh));

  form.append(
    field('URL has', text(rule.urlContains, (v) => ((rule.urlContains = v), refresh()))),
    field('URL lacks', text(rule.urlExcludes, (v) => ((rule.urlExcludes = v), refresh()))),
    field('MIME has', text(rule.mimeContains, (v) => ((rule.mimeContains = v), refresh()))),
    field(
      'Min kB',
      number(rule.minBytes / 1024 || 0, (v) => ((rule.minBytes = Math.round(v * 1024)), refresh())),
    ),
    field('Min px', number(rule.minPixels, (v) => ((rule.minPixels = v), refresh()))),
    field('Min secs', number(rule.minSeconds, (v) => ((rule.minSeconds = v), refresh()))),
    field('Subfolder', text(rule.folder, (v) => ((rule.folder = v), refresh()))),
  );

  form.append(
    note('Min px is the larger of width and height, so a 300×150 image passes "≥ 200".'),
  );
  return form;
}

function kindChips(rule, refresh) {
  const wrap = el('div', 'arch-kinds');
  for (const { id, label: text } of KINDS) {
    const chip = el('button', 'chip');
    chip.type = 'button';
    chip.textContent = text;
    const paint = () => chip.setAttribute('aria-pressed', String(rule.kinds.includes(id)));
    paint();
    chip.addEventListener('click', () => {
      rule.kinds = rule.kinds.includes(id)
        ? rule.kinds.filter((k) => k !== id)
        : [...rule.kinds, id];
      paint();
      refresh();
    });
    wrap.append(chip);
  }
  const hint = el('span', 'arch-kinds-hint', 'none selected = any type');
  wrap.append(hint);
  return wrap;
}

// ------------------------------------------------------------------ activity

/**
 * The two things you reach for when something did not get archived: try those
 * URLs again, and look at what the page actually requested.
 */
function maintenanceRow() {
  const row = el('div', 'arch-maint');

  const again = el('button', 'icon-btn', 'Reset seen');
  again.type = 'button';
  again.title = 'Archive these URLs again if they are seen once more';
  again.addEventListener('click', () => deps.onResetSeen());
  row.append(again);

  const rail = el('button', 'icon-btn', 'Open the rail');
  rail.type = 'button';
  rail.title = 'Every connection this tab made, which is where to look when nothing was saved';
  rail.addEventListener('click', () => deps.onShowRail());
  row.append(rail);

  return row;
}

function activitySection() {
  const section = document.createDocumentFragment();
  section.append(heading('Activity'));
  const list = el('div', 'arch-activity');
  list.id = 'arch-activity';
  section.append(list);
  return section;
}

function renderActivity() {
  paintTotals();
  const list = document.getElementById('arch-activity');
  if (!list) return;
  list.replaceChildren();
  if (!activity.length) {
    list.append(note('Nothing yet. Turn archiving on and reload the page.'));
    return;
  }
  for (const event of activity.slice().reverse()) {
    const row = el('div', `arch-event is-${event.action}`);
    row.append(el('span', 'arch-event-mark', mark(event.action)));
    const body = el('div', 'arch-event-body');
    body.append(el('span', 'arch-event-url', shortUrl(event.url)));
    const meta = [event.rule];
    // Worth seeing: these are the page's own bytes, salvaged after a refusal.
    if (event.via === 'deep') meta.push('via deep');
    if (event.width && event.height) meta.push(`${event.width}×${event.height}`);
    if (event.duration) meta.push(`${event.duration.toFixed(1)}s`);
    if (event.bytes) meta.push(humanBytes(event.bytes));
    if (event.action !== 'saved' && event.detail) meta.push(event.detail);
    body.append(el('span', 'arch-event-meta', meta.join(' · ')));
    row.append(body);
    row.title = event.action === 'saved' ? `Saved to ${event.detail}` : event.url;
    list.append(row);
  }
}

function mark(action) {
  if (action === 'saved') return '↓';
  if (action === 'failed') return '!';
  if (action === 'manifest') return '≡';
  if (action === 'working') return '…';
  return '–';
}

function shortUrl(url) {
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
    return name;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------------ blocked

/**
 * The blocklist: patterns never to archive, whatever a rule says.
 *
 * A box of lines rather than a list of rows with buttons. People arrive at a
 * blocklist with several hosts in mind at once, often pasted from somewhere,
 * and in a panel this narrow a row per pattern costs more than it gives.
 */
function blockedSection() {
  const section = document.createDocumentFragment();
  section.append(heading('Never archive'));
  section.append(
    note('One pattern per line. These win over every rule, so a URL that matches here is never fetched, measured or saved.'),
  );

  const box = el('textarea', 'arch-block-box');
  box.rows = 7;
  box.spellcheck = false;
  box.placeholder = ['*.gstatic.com', 'analytics.example.com', '*/tracking/*'].join('\n');
  box.value = (settings.blocklist || []).join('\n');

  const status = el('p', 'note arch-block-status');

  const describe = () => {
    const lines = splitPatterns(box.value);
    const usable = lines.map((line) => compilePattern(line)).filter(Boolean);
    // Every pattern compiles -- the characters are escaped, so there is no
    // such thing as a malformed one. What there is, is a pattern that blocks
    // the lot, which looks like a working list and archives nothing.
    const catchAll = usable.filter((entry) => CATCH_ALL.test(entry.pattern));
    status.classList.toggle('is-bad', catchAll.length > 0);
    if (catchAll.length) {
      status.textContent = `${catchAll[0].pattern} matches every URL — nothing would be archived`;
      return;
    }
    status.textContent = usable.length
      ? `${usable.length} pattern${usable.length === 1 ? '' : 's'} · saved as you type`
      : 'Nothing blocked. Every rule applies everywhere.';
  };

  box.addEventListener('input', () => {
    describe();
    queueSave(async () => {
      settings.blocklist = splitPatterns(box.value);
      await writeArchiveSettings(settings);
    });
  });
  describe();

  section.append(box, status);

  section.append(heading('How a pattern is read'));
  const help = el('dl', 'arch-block-help');
  for (const [pattern, meaning] of [
    ['*.gstatic.com', 'that host and anything under it, gstatic.com included'],
    ['analytics.example.com', 'that host exactly, not its subdomains'],
    ['*/tracking/*', 'any URL with /tracking/ in its path'],
    ['https://cdn.x.test/sprites/*', 'one folder on one host'],
  ]) {
    help.append(el('dt', null, pattern), el('dd', null, meaning));
  }
  section.append(help);
  section.append(
    note('A pattern with a / in it is matched against the whole URL; one without is matched against the hostname. * stands for any run of characters.'),
  );

  section.append(heading('Blocked this session'));
  const hits = activity.filter((event) => event.rule === 'blocklist');
  if (!hits.length) {
    section.append(note('Nothing yet. Each pattern is reported once per host, not once per request.'));
  } else {
    const list = el('div', 'arch-activity');
    for (const event of hits.slice().reverse()) {
      const row = el('div', 'arch-event is-skipped');
      row.append(el('span', 'arch-event-mark', '×'));
      const body = el('div', 'arch-event-body');
      body.append(el('span', 'arch-event-url', shortUrl(event.url)));
      body.append(el('span', 'arch-event-meta', event.detail));
      row.append(body);
      row.title = event.url;
      list.append(row);
    }
    section.append(list);
  }

  return section;
}

// ------------------------------------------------------------------ saved

// The Saved tab is a gallery: thumbnails of what was kept, nothing else.
// Everything about one file — the measurements, where it came from, and a
// preview of the actual saved bytes — lives one click deeper.

/** The file being shown in full, by download id, or null for the grid. */
let openItem = null;

function savedSection() {
  const section = document.createDocumentFragment();

  // The tools live outside the repainted area so typing in the filter does not
  // rebuild the field under the caret.
  const tools = el('div', 'arch-saved-tools');
  tools.id = 'arch-saved-tools';

  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Filter by name, host or rule';
  search.value = savedQuery;
  search.spellcheck = false;
  search.setAttribute('aria-label', 'Filter the saved files');
  search.addEventListener('input', () => {
    savedQuery = search.value.trim();
    renderSaved();
  });
  tools.append(search);

  const buttons = el('div', 'arch-saved-buttons');

  const folder = el('button', 'chip', 'Downloads');
  folder.type = 'button';
  folder.title = 'Open the Downloads folder';
  folder.addEventListener('click', () => chrome.downloads.showDefaultFolder());

  const copy = el('button', 'chip', 'Copy list');
  copy.type = 'button';
  copy.title = 'Copy the visible files as tab-separated text';
  copy.addEventListener('click', async () => {
    const rows = visibleSaved();
    if (!rows.length) return deps.toast('Nothing to copy');
    const text = [
      ['saved', 'file', 'url', 'rule', 'bytes', 'width', 'height', 'seconds'].join('\t'),
      ...rows.map((r) =>
        [
          new Date(r.at).toISOString(),
          r.path,
          r.url,
          r.rule,
          r.bytes ?? '',
          r.width ?? '',
          r.height ?? '',
          r.duration ? r.duration.toFixed(1) : '',
        ].join('\t'),
      ),
    ].join('\n');
    await navigator.clipboard.writeText(text);
    deps.toast(`Copied ${rows.length} file${rows.length === 1 ? '' : 's'}`);
  });

  const wipe = el('button', 'chip', 'Clear list');
  wipe.type = 'button';
  wipe.title = 'Forget this list. The files stay on disk.';
  wipe.addEventListener('click', async () => {
    await clearHistory();
    saved = [];
    openItem = null;
    renderSaved();
    deps.toast('List cleared — files kept');
  });

  buttons.append(folder, copy, wipe);
  tools.append(buttons);
  section.append(tools);

  const list = el('div', 'arch-saved');
  list.id = 'arch-saved';
  section.append(list);
  return section;
}

async function loadSaved() {
  if (!savedLoaded) {
    saved = await readHistory();
    savedLoaded = true;
  }
  renderSaved();
}

function visibleSaved() {
  return saved.filter((record) => matchRecord(record, savedQuery));
}

function renderSaved() {
  const list = document.getElementById('arch-saved');
  if (!list) return;

  // A file can be forgotten, or the list cleared, while it is open.
  const record = openItem === null ? null : saved.find((r) => r.id === openItem);
  if (openItem !== null && !record) openItem = null;

  const tools = document.getElementById('arch-saved-tools');
  if (tools) tools.hidden = Boolean(record);

  list.replaceChildren();
  if (record) {
    list.append(itemView(record));
    return;
  }

  const rows = visibleSaved();
  if (!rows.length) {
    list.append(
      note(
        saved.length
          ? 'Nothing matches that filter.'
          : 'No files yet. Turn archiving on, then reload the page you want to keep.',
      ),
    );
    return;
  }

  const bytes = rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
  list.append(
    el(
      'div',
      'arch-saved-count',
      `${rows.length} file${rows.length === 1 ? '' : 's'} kept  ·  ${humanBytes(bytes)} on disk`,
    ),
  );

  for (const group of groupByHost(rows)) {
    const head = el('div', 'arch-saved-host');
    head.append(el('span', 'arch-saved-host-name', group.host));
    head.append(
      el('span', 'arch-saved-host-meta', `${group.items.length} · ${humanBytes(group.bytes)}`),
    );
    head.append(manifestButton(group.host));
    list.append(head);

    const grid = el('div', 'arch-grid');
    for (const item of group.items) grid.append(tile(item));
    list.append(grid);
  }
}

// ------------------------------------------------------------------ the grid

function tile(record) {
  const button = el('button', 'arch-tile');
  button.type = 'button';
  button.title = [baseName(record.path), sizeLine(record), relTime(record.at)]
    .filter(Boolean)
    .join('\n');
  if (record.state === 'interrupted') button.classList.add('is-failed');

  if (record.thumb) {
    const img = document.createElement('img');
    img.src = record.thumb;
    img.alt = '';
    img.loading = 'lazy';
    button.append(img);
  } else {
    button.append(el('span', 'arch-tile-glyph', glyphFor(record.mime)));
  }

  // A thumbnail alone cannot say "this one plays".
  const kind = kindOf(record.mime);
  if (kind === 'video' || kind === 'audio') {
    button.append(el('span', 'arch-tile-badge', kind === 'video' ? '▶' : '♪'));
  }

  button.addEventListener('click', () => {
    openItem = record.id;
    renderSaved();
  });
  return button;
}

// ------------------------------------------------------------------ one file

function itemView(record) {
  const wrap = el('div', 'arch-item');

  const back = el('button', 'arch-item-back', '← All files');
  back.type = 'button';
  back.addEventListener('click', () => {
    openItem = null;
    renderSaved();
  });

  const preview = el('div', 'arch-item-preview');
  preview.append(note('Looking for the file…'));
  paintPreview(preview, record);

  const name = el('div', 'arch-item-name', baseName(record.path));

  const facts = el('dl', 'arch-item-facts');
  for (const [term, value] of factsOf(record)) {
    facts.append(el('dt', null, term), el('dd', null, value));
  }

  wrap.append(back, preview, name, facts, itemActions(record));
  return wrap;
}

function factsOf(record) {
  const facts = [];
  if (record.width && record.height) facts.push(['Size', `${record.width} × ${record.height}`]);
  if (record.duration) facts.push(['Length', `${record.duration.toFixed(1)}s`]);
  if (record.bytes) facts.push(['Bytes', humanBytes(record.bytes)]);
  facts.push(['Saved', new Date(record.at).toLocaleString()]);
  facts.push(['Rule', record.rule || '—']);
  if (record.mime) facts.push(['Type', record.mime]);
  // Worth saying: these are the page's own bytes, kept after a refusal.
  if (record.via === 'deep') facts.push(['Source', "the page's own bytes (deep capture)"]);
  if (record.state === 'interrupted') {
    facts.push(['Problem', record.error || 'the download did not finish']);
  }
  facts.push(['File', record.path]);
  facts.push(['From', record.url]);
  return facts;
}

function itemActions(record) {
  const row = el('div', 'arch-item-actions');

  const open = el('button', 'chip', 'Open');
  open.type = 'button';
  open.title = 'Open the file in whatever your system uses for it';
  open.addEventListener('click', () => withFile(record, (id) => chrome.downloads.open(id)));

  const show = el('button', 'chip', 'Folder');
  show.type = 'button';
  show.title = 'Show the file in its folder';
  show.addEventListener('click', () => withFile(record, (id) => chrome.downloads.show(id)));

  const copy = el('button', 'chip', 'Copy URL');
  copy.type = 'button';
  copy.title = 'Copy the address it came from';
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(record.url);
    deps.toast('URL copied');
  });

  const forget = el('button', 'chip', 'Forget');
  forget.type = 'button';
  forget.title = 'Remove this from the list. The file stays on disk.';
  forget.addEventListener('click', async () => {
    await forgetRecord(record.id);
    saved = saved.filter((r) => r.id !== record.id);
    openItem = null;
    renderSaved();
  });

  row.append(open, show, copy, forget);
  return row;
}

// ------------------------------------------------------------------ preview

const NO_FILE_ACCESS =
  'Chrome will not let the panel read saved files until you allow it: open ' +
  'chrome://extensions, click Details on this extension, and turn on "Allow ' +
  'access to file URLs". Until then, Open still works.';

/**
 * Show the bytes that were saved, read back off disk — never re-requested from
 * the site, which may well be gone or refuse us.
 */
async function paintPreview(host, record) {
  const [found] = await chrome.downloads.search({ id: record.id }).catch(() => []);
  if (openItem !== record.id) return; // they moved on while we were asking

  if (!found || found.exists === false) {
    host.replaceChildren(unavailable(record, 'That file is no longer on disk.'));
    return;
  }
  if (found.state === 'in_progress') {
    host.replaceChildren(unavailable(record, 'Chrome is still writing this file.'));
    return;
  }

  const kind = kindOf(record.mime);
  const url = fileUrlFor(found.filename);
  if (!url || kind === 'other') {
    host.replaceChildren(unavailable(record, 'There is nothing to play or show for this type.'));
    return;
  }

  let node;
  if (kind === 'image') {
    node = new Image();
    node.alt = baseName(record.path);
  } else {
    node = document.createElement(kind === 'video' ? 'video' : 'audio');
    node.controls = true;
    node.preload = 'metadata';
    if (kind === 'video' && record.thumb) node.poster = record.thumb;
  }

  node.className = `arch-item-media is-${kind}`;
  node.addEventListener('error', () => host.replaceChildren(unavailable(record, NO_FILE_ACCESS)), {
    once: true,
  });
  node.src = url;
  host.replaceChildren(node);
}

/** What to show when the file itself cannot be put on screen. */
function unavailable(record, message) {
  const wrap = el('div', 'arch-item-blocked');
  if (record.thumb) {
    const img = document.createElement('img');
    img.src = record.thumb;
    img.alt = '';
    wrap.append(img);
  } else {
    wrap.append(el('span', 'arch-item-glyph', glyphFor(record.mime)));
  }
  wrap.append(note(message));
  return wrap;
}

// ------------------------------------------------------------------ helpers

/** Chrome keeps its own record of a download; check it before pointing at it. */
async function withFile(record, run) {
  const [found] = await chrome.downloads.search({ id: record.id }).catch(() => []);
  if (!found || found.exists === false) {
    deps.toast('That file is no longer on disk');
    return;
  }
  try {
    await run(record.id);
  } catch (error) {
    deps.toast(String(error?.message || error));
  }
}

function kindOf(mime) {
  const type = String(mime || '');
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return 'other';
}

function glyphFor(mime) {
  const kind = kindOf(mime);
  if (kind === 'image') return '▢';
  if (kind === 'video') return '▶';
  if (kind === 'audio') return '♪';
  return '•';
}

function sizeLine(record) {
  const parts = [];
  if (record.width && record.height) parts.push(`${record.width}×${record.height}`);
  if (record.duration) parts.push(`${record.duration.toFixed(1)}s`);
  if (record.bytes) parts.push(humanBytes(record.bytes));
  return parts.join(' · ');
}

function baseName(path) {
  return String(path || '').split('/').filter(Boolean).pop() || '(file)';
}

function relTime(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(at).toLocaleDateString();
}

// ------------------------------------------------------------- manifest file

function manifestButton(host) {
  const button = el('button', 'arch-saved-manifest', 'manifest');
  button.type = 'button';
  button.title =
    `Write an inventory of every ${host} file into its folder.
` +
    'Covers the whole host, not just the rows the filter is showing.';
  button.addEventListener('click', () => writeManifest(host));
  return button;
}

async function writeManifest(host) {
  // An inventory of a folder has to describe the whole folder, so this ignores
  // the filter box and takes every row for the host.
  const records = saved.filter((record) => (record.host || 'unknown') === host);
  if (!records.length) return deps.toast('Nothing to write');

  const filename = manifestPathFor(settings.folder, host);
  const prefix = filename.split('/').slice(0, 2).join('/');
  const manifest = buildManifest({ host, prefix, records });

  // The side panel is a normal extension page, so it can make the blob itself;
  // no need to go round the service worker for this one.
  const blobUrl = URL.createObjectURL(
    new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }),
  );
  try {
    const id = await chrome.downloads.download({
      url: blobUrl,
      filename,
      // Re-writing it should replace the old one, not leave manifest (1).json.
      conflictAction: 'overwrite',
      saveAs: false,
    });
    releaseWhenSettled(id, blobUrl);
    const kept = manifest.archivist.files;
    deps.toast(`Manifest written · ${kept} file${kept === 1 ? '' : 's'}`);
  } catch (error) {
    URL.revokeObjectURL(blobUrl);
    deps.toast(String(error?.message || error));
  }
}

const manifestBlobs = new Map(); // downloadId -> blob URL
let watchingDownloads = false;

function releaseWhenSettled(id, blobUrl) {
  manifestBlobs.set(id, blobUrl);
  if (!watchingDownloads) {
    watchingDownloads = true;
    chrome.downloads.onChanged.addListener((delta) => {
      const state = delta.state?.current;
      if (state !== 'complete' && state !== 'interrupted') return;
      const held = manifestBlobs.get(delta.id);
      if (!held) return;
      manifestBlobs.delete(delta.id);
      URL.revokeObjectURL(held);
    });
  }
  // A few kB never takes this long; the timer is only here so a download that
  // never reports back cannot leak the blob for as long as the panel is open.
  setTimeout(() => {
    if (!manifestBlobs.has(id)) return;
    manifestBlobs.delete(id);
    URL.revokeObjectURL(blobUrl);
  }, 60_000);
}

// ------------------------------------------------------------------ helpers

function el(tag, className, textContent) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent !== undefined) node.textContent = textContent;
  return node;
}

function heading(textContent) {
  return el('h3', null, textContent);
}

function note(textContent) {
  return el('p', 'note', textContent);
}

function label(textContent) {
  return el('div', 'arch-label', textContent);
}

function field(name, input) {
  const row = el('label', 'arch-field');
  row.append(el('span', null, name), input);
  return row;
}

function text(value, onChange) {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = value ?? '';
  input.spellcheck = false;
  input.addEventListener('input', () => onChange(input.value.trim()));
  return input;
}

function number(value, onChange) {
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '0';
  input.value = String(value ?? 0);
  input.addEventListener('input', () => onChange(Number(input.value) || 0));
  return input;
}

function queueSave(run) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(run, SAVE_DEBOUNCE_MS);
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
