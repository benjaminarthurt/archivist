// Turning a URL into a path under the user's Downloads folder.
//
// chrome.downloads rejects absolute paths, `..`, and the characters Windows
// forbids, so every segment is scrubbed. Variants of one path that differ only
// by query string would otherwise collide, so a short digest of the query is
// folded into the filename.

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/webm': 'weba',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/css': 'css',
  'text/html': 'html',
  'text/javascript': 'js',
  'font/woff2': 'woff2',
};

export function filenameFor(url, { base = 'archivist', folder = '', mime = '', extension = '' } = {}) {
  const parsed = new URL(url);
  const parts = [segment(base) || 'archivist', segment(parsed.hostname) || 'unknown'];

  for (const piece of String(folder).split('/')) {
    const clean = segment(piece);
    if (clean) parts.push(clean);
  }

  const path = safeDecode(parsed.pathname).replace(/^\/+/, '').split('/');
  let name = path.pop() || '';
  for (const piece of path) {
    const clean = segment(piece);
    if (clean) parts.push(clean);
  }

  name = segment(name) || 'index';
  const query = meaningfulQuery(parsed.searchParams);
  if (query) name = beforeExtension(name, `~${digest(query)}`);
  parts.push(withExtension(name, mime, extension));
  return parts.join('/');
}

// Query parameters that identify the request rather than the file: a signature
// and its expiry, or a cache-buster. A CDN re-signs every visit, so folding
// these into the filename would save the same picture again under a new name
// each time the page is opened.
const EPHEMERAL_PARAMS = new Set([
  'expires',
  'signature',
  'sig',
  'key-pair-id',
  'policy',
  'token',
  'access_token',
  'auth',
  'ngsw-bypass',
  '_',
  'cb',
  'cachebuster',
]);

const EPHEMERAL_PREFIXES = ['x-amz-', 'x-goog-', 'goog-'];

function isEphemeral(name) {
  const key = name.toLowerCase();
  if (EPHEMERAL_PARAMS.has(key)) return true;
  return EPHEMERAL_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * The part of a query string that distinguishes one file from another, sorted
 * so parameter order cannot change the name. Empty when every parameter was
 * about delivery, in which case the name needs no digest at all.
 */
function meaningfulQuery(params) {
  const kept = [];
  for (const [key, value] of params) {
    if (!isEphemeral(key)) kept.push(`${key}=${value}`);
  }
  return kept.sort().join('&');
}

function segment(text) {
  return String(text ?? '')
    .replace(/[<>:"/\|?*\u0000-\u001f]/g, '_')
    // chrome.downloads refuses a filename containing `..`, and a folder the
    // user typed is the one place a run of dots reaches this far.
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80);
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function beforeExtension(name, suffix) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return name + suffix;
  return `${name.slice(0, dot)}${suffix}${name.slice(dot)}`;
}

function withExtension(name, mime, forced) {
  const dot = name.lastIndexOf('.');
  const current = dot > 0 ? name.slice(dot + 1) : '';
  // An HLS playlist is named .m3u8 but what gets written is the joined video,
  // so the caller can say what the file actually is.
  if (forced) return `${dot > 0 ? name.slice(0, dot) : name}.${forced}`;
  if (current && current.length <= 5 && /^[a-z0-9]+$/i.test(current)) return name;
  const ext = MIME_EXT[String(mime || '').toLowerCase().split(';')[0].trim()];
  return ext ? `${name}.${ext}` : name;
}

function digest(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).slice(0, 6);
}

/**
 * Where a host's manifest goes: alongside that host's files, so a folder of
 * archived content carries its own inventory.
 */
export function manifestPathFor(base, host, name = 'archivist-manifest.json') {
  return [
    segment(base) || 'archivist',
    segment(host) || 'unknown',
    segment(name) || 'archivist-manifest.json',
  ].join('/');
}

/**
 * A file: URL for a path chrome.downloads reported, so the panel can preview
 * the bytes that were actually saved rather than asking the site for them
 * again. Chrome only loads these once the extension has "Allow access to file
 * URLs"; the panel says so when a preview fails.
 */
export function fileUrlFor(localPath) {
  const slashed = String(localPath ?? '').replace(/\\/g, '/');
  if (!slashed) return '';
  // A Windows path starts at a drive letter, a POSIX one at the root.
  const rooted = slashed.startsWith('/') ? slashed : `/${slashed}`;
  return `file://${encodeURI(rooted).replace(/[?#]/g, (c) => (c === '?' ? '%3F' : '%23'))}`;
}
