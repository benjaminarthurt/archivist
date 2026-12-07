// The service worker has to survive being loaded.
//
// This exists because a refactor once deleted a function the worker still
// referenced, and nothing caught it: the file parsed, the unit tests never
// imported it, and Chrome only said "Service worker registration failed" when
// the extension was reloaded by hand. Importing the worker against a stubbed
// Chrome turns that into a test failure.

import assert from 'node:assert/strict';

const registered = [];
const calls = [];

/** An event the worker may subscribe to. */
function event(name) {
  return {
    addListener: (fn) => {
      registered.push(name);
      assert.equal(typeof fn, 'function', `${name} was given a ${typeof fn}, not a function`);
    },
    removeListener: () => {},
  };
}

const store = {};
function area() {
  return {
    get: async (keys) => {
      const list = keys === null || keys === undefined ? Object.keys(store) : [].concat(keys);
      const out = {};
      for (const key of list) if (key in store) out[key] = store[key];
      return out;
    },
    set: async (obj) => void Object.assign(store, obj),
    remove: async (key) => void delete store[key],
  };
}

globalThis.chrome = {
  runtime: {
    onConnect: event('runtime.onConnect'),
    onMessage: event('runtime.onMessage'),
    sendMessage: async () => ({ ok: true }),
  },
  storage: { local: area(), session: area(), onChanged: event('storage.onChanged') },
  tabs: { onRemoved: event('tabs.onRemoved'), get: async () => ({}) },
  downloads: {
    onChanged: event('downloads.onChanged'),
    download: async () => 1,
  },
  offscreen: { hasDocument: async () => true, createDocument: async () => {} },
  sidePanel: {
    setPanelBehavior: async (options) => {
      calls.push(['sidePanel.setPanelBehavior', options]);
    },
  },
  debugger: {
    onEvent: event('debugger.onEvent'),
    onDetach: event('debugger.onDetach'),
    attach: async () => {},
    detach: async () => {},
    sendCommand: async () => ({}),
  },
  webRequest: {
    onBeforeRequest: event('webRequest.onBeforeRequest'),
    onBeforeRedirect: event('webRequest.onBeforeRedirect'),
    onSendHeaders: event('webRequest.onSendHeaders'),
    onHeadersReceived: event('webRequest.onHeadersReceived'),
    onCompleted: event('webRequest.onCompleted'),
    onErrorOccurred: event('webRequest.onErrorOccurred'),
  },
};

let passed = 0;
const fails = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    fails.push(`${name}: ${error.message}`);
  }
}

// Any ReferenceError, missing export or bad listener shows up right here —
// this is the import Chrome does when it registers the worker.
let bootError = null;
try {
  await import('../src/service-worker.js');
  // Listener registration finishes synchronously; the storage reads behind it
  // do not, so give the microtasks a turn before looking.
  await new Promise((r) => setTimeout(r, 50));
} catch (error) {
  bootError = error;
}

check('the service worker loads', () => {
  assert.equal(bootError, null, bootError ? `${bootError.message}\n${bootError.stack}` : '');
});

check('both collectors are installed', () => {
  assert.ok(registered.includes('webRequest.onCompleted'), 'shallow collector missing');
  assert.ok(registered.includes('debugger.onEvent'), 'deep collector missing');
});

check('the archiver is listening for what it needs', () => {
  assert.ok(registered.includes('downloads.onChanged'), 'download states would never be recorded');
  assert.ok(
    registered.includes('runtime.onMessage'),
    'progress from the offscreen document would never arrive',
  );
  assert.ok(registered.includes('storage.onChanged'), 'rule edits would never be picked up');
});

check('the panel can connect, and the toolbar icon opens it', () => {
  assert.ok(registered.includes('runtime.onConnect'), 'the panel port is unreachable');
  assert.deepEqual(calls, [['sidePanel.setPanelBehavior', { openPanelOnActionClick: true }]]);
});

check('a closing tab is cleaned up', () => {
  assert.ok(registered.includes('tabs.onRemoved'));
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
