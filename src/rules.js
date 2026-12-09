// Archival rules: the shape, the presets, and the two-phase matching the
// archiver runs against them.
//
// Matching is split because the cheap half (type, URL, MIME, declared bytes)
// can reject a request without touching the network, while the expensive half
// (pixel dimensions, media duration) needs the actual bytes in hand.

import { kindForMime } from './kinds.js';

export const DEFAULT_SETTINGS = {
  enabled: false,
  scope: 'tab', // 'tab' archives only the tab you switched it on for; 'all' every tab
  tabId: null,
  folder: 'archivist',
  // Keep each host's archivist-manifest.json current as files land.
  manifest: true,
  // Save video and audio when playback starts, rather than when the page's own
  // request finishes — which for streamed media means never, unless you watch
  // to the end.
  eagerMedia: false,
  // Patterns never to archive, whatever a rule says. One per entry; see
  // src/blocklist.js for what they match.
  blocklist: [],
};

export function newRule(patch = {}) {
  return {
    id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    enabled: true,
    name: 'New rule',
    kinds: [], // empty means any resource kind
    urlContains: '',
    urlExcludes: '',
    mimeContains: '',
    minBytes: 0,
    minPixels: 0, // largest dimension, images and video
    minSeconds: 0, // audio and video
    folder: '',
    ...patch,
  };
}

// Named starting points, because most people want one of these three.
export const PRESETS = [
  {
    label: 'Images ≥ 200px',
    rule: { name: 'Images ≥ 200px', kinds: ['img'], minPixels: 200, folder: 'images' },
  },
  {
    label: 'Audio',
    rule: { name: 'Audio', kinds: ['media', 'fetch', 'other'], mimeContains: 'audio', folder: 'audio' },
  },
  {
    label: 'Video ≥ 200px',
    rule: {
      name: 'Video ≥ 200px',
      kinds: ['media', 'fetch', 'other'],
      mimeContains: 'video',
      minPixels: 200,
      folder: 'video',
    },
  },
  {
    label: 'Everything on this page',
    rule: { name: 'Everything', kinds: [], minBytes: 1024 },
  },
];

/** Does this rule need the bytes before it can decide? */
export function needsProbe(rule) {
  return rule.minPixels > 0 || rule.minSeconds > 0;
}

/**
 * Phase one: everything decidable from the request metadata alone.
 * Returns null when it matches, or a short reason when it does not.
 */
export function rejectOnMetadata(rule, entry) {
  if (!rule.enabled) return 'rule off';
  if (rule.kinds.length && !matchesKind(rule, entry)) return 'kind';
  if (rule.urlContains && !entry.url.toLowerCase().includes(rule.urlContains.toLowerCase())) {
    return 'url';
  }
  if (rule.urlExcludes && entry.url.toLowerCase().includes(rule.urlExcludes.toLowerCase())) {
    return 'excluded';
  }
  if (rule.mimeContains) {
    const mime = (entry.mimeType || '').toLowerCase();
    if (!mime.includes(rule.mimeContains.toLowerCase())) return 'mime';
  }
  // Only reject on a size we actually know; an absent Content-Length is checked
  // again once the bytes arrive.
  const declared = declaredSize(entry);
  if (rule.minBytes > 0 && typeof declared === 'number' && declared < rule.minBytes) {
    return 'too small';
  }
  return null;
}

/**
 * A rule's types, against both how the request was made and what came back.
 *
 * A page that fetches an image by XHR and hands it to a blob URL produces a
 * request of kind 'fetch' carrying `Content-Type: image/jpeg`. An Images rule
 * is about the content, so either answer satisfies it.
 */
function matchesKind(rule, entry) {
  if (rule.kinds.includes(entry.kind)) return true;
  const byMime = kindForMime(entry.mimeType);
  return byMime !== undefined && rule.kinds.includes(byMime);
}

/**
 * The size to judge a rule on before the bytes are in hand.
 *
 * `transferSize` is what came over the wire, which is 0 for a response served
 * from the cache — a real answer to a different question. Falling back to the
 * declared length keeps a cached file from being rejected as empty.
 */
function declaredSize(entry) {
  if (typeof entry.transferSize === 'number' && entry.transferSize > 0) {
    return entry.transferSize;
  }
  return typeof entry.size === 'number' ? entry.size : undefined;
}

/**
 * Phase two, against { bytes, width, height, duration } from the probe.
 * width/height/duration are undefined when they could not be determined.
 */
export function rejectOnMedia(rule, probe) {
  if (rule.minBytes > 0 && probe.bytes < rule.minBytes) return 'too small';
  if (rule.minPixels > 0) {
    if (probe.width === undefined || probe.height === undefined) return 'no dimensions';
    if (Math.max(probe.width, probe.height) < rule.minPixels) return 'too small on screen';
  }
  if (rule.minSeconds > 0) {
    if (probe.duration === undefined) return 'no duration';
    if (probe.duration < rule.minSeconds) return 'too short';
  }
  return null;
}

/** One line describing a rule, for the list in the panel. */
export function describeRule(rule) {
  const parts = [];
  parts.push(rule.kinds.length ? rule.kinds.join(', ') : 'any type');
  if (rule.mimeContains) parts.push(`mime ~ ${rule.mimeContains}`);
  if (rule.urlContains) parts.push(`url ~ ${rule.urlContains}`);
  if (rule.urlExcludes) parts.push(`not ~ ${rule.urlExcludes}`);
  if (rule.minPixels > 0) parts.push(`≥ ${rule.minPixels}px`);
  if (rule.minSeconds > 0) parts.push(`≥ ${rule.minSeconds}s`);
  if (rule.minBytes > 0) parts.push(`≥ ${Math.round(rule.minBytes / 1024)} kB`);
  return parts.join(' · ');
}

// ------------------------------------------------------------------ storage

export async function readRules() {
  const got = await chrome.storage.local.get(['archiveRules', 'archiveSettings']).catch(() => ({}));
  return {
    rules: Array.isArray(got?.archiveRules) ? got.archiveRules : [],
    settings: { ...DEFAULT_SETTINGS, ...(got?.archiveSettings || {}) },
  };
}

export async function writeRules(rules) {
  await chrome.storage.local.set({ archiveRules: rules });
}

export async function writeArchiveSettings(settings) {
  await chrome.storage.local.set({ archiveSettings: settings });
}
