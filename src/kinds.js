// Maps Chrome's webRequest resourceType values onto the short, DevTools-style
// buckets the panel filters by.

const TYPE_TO_KIND = {
  main_frame: 'doc',
  sub_frame: 'doc',
  stylesheet: 'css',
  script: 'js',
  image: 'img',
  imageset: 'img',
  font: 'font',
  xmlhttprequest: 'fetch',
  media: 'media',
  websocket: 'ws',
  webtransport: 'ws',
  object: 'other',
  ping: 'other',
  csp_report: 'other',
  webbundle: 'other',
  other: 'other',
};

export function kindFor(resourceType) {
  return TYPE_TO_KIND[resourceType] || 'other';
}

// Order the chips appear in, with the label shown on each.
export const KINDS = [
  { id: 'fetch', label: 'Fetch/XHR' },
  { id: 'js', label: 'JS' },
  { id: 'css', label: 'CSS' },
  { id: 'img', label: 'Img' },
  { id: 'media', label: 'Media' },
  { id: 'font', label: 'Font' },
  { id: 'doc', label: 'Doc' },
  { id: 'ws', label: 'WS' },
  { id: 'other', label: 'Other' },
];

// The DevTools protocol reports its own ResourceType spelling, distinct from
// webRequest's. Deep capture goes through this map instead.
const CDP_TYPE_TO_KIND = {
  Document: 'doc',
  Stylesheet: 'css',
  Script: 'js',
  Image: 'img',
  Font: 'font',
  XHR: 'fetch',
  Fetch: 'fetch',
  EventSource: 'fetch',
  Media: 'media',
  WebSocket: 'ws',
  Ping: 'other',
  Manifest: 'other',
  TextTrack: 'other',
  CSPViolationReport: 'other',
  Preflight: 'other',
  SignedExchange: 'other',
  Prefetch: 'other',
  Other: 'other',
};

export function kindForCdp(resourceType) {
  return CDP_TYPE_TO_KIND[resourceType] || 'other';
}

// What a response's own Content-Type says it is, in the same buckets.
//
// A page may load an image by <img src> (resourceType image, kind 'img') or by
// fetching it and wrapping the bytes in a blob URL (resourceType
// xmlhttprequest, kind 'fetch'). Both are images; only the delivery differs.
// Rules are written about content, so the MIME gets a say in the bucket.
export function kindForMime(mime) {
  const type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (type.startsWith('image/')) return 'img';
  if (type.startsWith('video/') || type.startsWith('audio/')) return 'media';
  if (type.startsWith('font/')) return 'font';
  return undefined;
}
