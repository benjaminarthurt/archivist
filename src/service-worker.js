// Wiring only: lifecycle, the panel port, and the two collectors.
//
//   shallow.js  webRequest — always on, metadata only, invisible to the page
//   deep.js     chrome.debugger — opt-in per tab, full DevTools-protocol detail
//
// Lifetime note: an MV3 service worker is evicted when idle. An open panel port
// keeps it alive; when no panel is open the log is checkpointed into
// chrome.storage.session so an eviction does not lose it for the session.

import {
  archiveState,
  consider,
  considerStart,
  initArchive,
  persistSeen,
  resetSeen,
} from './archive.js';
import { flushManifests } from './manifest.js';
import { installShallowCollector } from './shallow.js';
import { attach, detach, detachAll, fetchBody, installDeepCollector, isDeep } from './deep.js';
import {
  addPort,
  applySettings,
  clearLog,
  loadSettings,
  onEntryDone,
  onEntryStart,
  portCount,
  removePort,
  restoreOnce,
  settings,
  snapshot,
} from './store.js';

installShallowCollector();
installDeepCollector();
initArchive();
onEntryDone(consider);
onEntryStart(considerStart);
loadSettings();
restoreOnce();

chrome.tabs.onRemoved.addListener((tabId) => {
  if (isDeep(tabId)) detach(tabId, 'tab-closed');
  clearLog(tabId, { announce: false });
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'network-rail') return;
  addPort(port);
  port.onDisconnect.addListener(() => {
    removePort(port);
    // Leaving a tab attached once the last panel is gone would strand Chrome's
    // "being debugged" banner with nothing to show it in.
    if (portCount() === 0) {
      detachAll('panel-closed');
      persistSeen();
      // The worker is about to go idle, and a timer waiting on a quiet host
      // would go with it.
      flushManifests();
    }
  });
  port.postMessage({ type: 'settings', settings: { ...settings } });

  port.onMessage.addListener(async (msg) => {
    switch (msg.type) {
      case 'subscribe': {
        await restoreOnce();
        port.postMessage({
          type: 'snapshot',
          tabId: msg.tabId,
          entries: snapshot(msg.tabId),
          deep: isDeep(msg.tabId),
          settings: { ...settings },
        });
        break;
      }

      case 'clear':
        clearLog(msg.tabId);
        break;

      case 'archiveState':
        port.postMessage({ type: 'archiveState', ...archiveState() });
        break;

      case 'archiveForget':
        resetSeen();
        port.postMessage({ type: 'archiveState', ...archiveState() });
        break;

      case 'setSettings':
        applySettings(msg.settings);
        break;

      case 'deepOn': {
        const result = await attach(msg.tabId);
        port.postMessage({ type: 'deepResult', tabId: msg.tabId, ...result });
        break;
      }

      case 'deepOff':
        await detach(msg.tabId, 'off');
        break;

      case 'getBody': {
        const result = await fetchBody(msg.tabId, msg.key);
        port.postMessage({ type: 'body', tabId: msg.tabId, key: msg.key, ...result });
        break;
      }

      default:
        break;
    }
  });
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
