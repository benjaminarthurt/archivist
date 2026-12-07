// HLS playlists: enough of RFC 8216 to archive one video as one file.
//
// An .m3u8 is not video. It is a text index, either of other playlists (a
// master, one per quality) or of the segments that actually carry the picture.
// The archiver's usual unit — one request, one file — does not fit: a video is
// a playlist plus a few hundred segment requests. So a playlist is treated as
// the unit of work, and the segments it names are fetched and joined.
//
// Everything here is pure text handling, so it can be tested without a browser.
// The fetching, decrypting and joining happens in the offscreen document.

const PLAYLIST_MIMES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/mpegurl',
  'vnd.apple.mpegurl',
];

/** Is this response an HLS playlist rather than a file we can save as it is? */
export function isPlaylist({ mimeType, url } = {}) {
  const mime = String(mimeType || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (PLAYLIST_MIMES.includes(mime)) return true;
  // Plenty of servers send a playlist as text/plain or octet-stream.
  const path = String(url || '')
    .split('?')[0]
    .toLowerCase();
  return path.endsWith('.m3u8') || path.endsWith('.m3u');
}

/** Does the text actually look like one? Cheap guard before parsing. */
export function looksLikePlaylist(text) {
  return /^\s*#EXTM3U/.test(String(text || ''));
}

/**
 * One playlist, parsed.
 *
 * A master returns { kind: 'master', variants }. A media playlist returns
 * { kind: 'media', segments, initUrl, encryption, duration, live }.
 */
export function parsePlaylist(text, baseUrl) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const variants = [];
  const segments = [];
  let initUrl;
  let encryption = null;
  let duration = 0;
  let live = true; // absent #EXT-X-ENDLIST means it is still being written
  let pendingVariant = null;
  let pendingDuration = 0;
  let sequence = 0;
  let sawMediaSequence = false;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number.parseFloat(line.slice('#EXTINF:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const map = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (map.URI) initUrl = resolveUrl(map.URI, baseUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const key = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = String(key.METHOD || '').toUpperCase();
      encryption =
        method === 'NONE'
          ? null
          : {
              method,
              uri: key.URI ? resolveUrl(key.URI, baseUrl) : undefined,
              iv: key.IV,
            };
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      sawMediaSequence = true;
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) {
      live = false;
      continue;
    }
    if (line.startsWith('#')) continue;

    // A bare line is a URI, belonging to whichever tag came before it.
    if (pendingVariant) {
      variants.push({
        url: resolveUrl(line, baseUrl),
        bandwidth: Number.parseInt(pendingVariant.BANDWIDTH || pendingVariant['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
        resolution: pendingVariant.RESOLUTION,
        ...dimensionsFrom(pendingVariant.RESOLUTION),
      });
      pendingVariant = null;
      continue;
    }
    segments.push({
      url: resolveUrl(line, baseUrl),
      duration: pendingDuration,
      sequence: sequence + segments.length,
      encryption,
    });
    duration += pendingDuration;
    pendingDuration = 0;
  }

  if (variants.length && !segments.length) {
    return { kind: 'master', variants };
  }
  return {
    kind: 'media',
    segments,
    initUrl,
    encryption,
    duration: duration || undefined,
    live,
    // A live window has no beginning; only the part still listed can be had.
    sawMediaSequence,
  };
}

/**
 * The variant worth keeping: the highest resolution, and among equals the
 * highest bitrate. Archiving is the one case where the largest is wanted.
 */
export function pickVariant(variants) {
  if (!Array.isArray(variants) || !variants.length) return undefined;
  return [...variants].sort((a, b) => {
    const pixelsA = (a.width || 0) * (a.height || 0);
    const pixelsB = (b.width || 0) * (b.height || 0);
    if (pixelsA !== pixelsB) return pixelsB - pixelsA;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  })[0];
}

/**
 * What a joined set of segments should be called and typed.
 *
 * MPEG-TS segments concatenate into a .ts that players handle directly. fMP4
 * segments, with their init segment in front, are an .mp4 — which is exactly
 * what the browser's own streaming buffer is fed.
 */
export function containerFor({ initUrl, segments = [] } = {}) {
  const first = String(segments[0]?.url || '')
    .split('?')[0]
    .toLowerCase();
  if (initUrl || first.endsWith('.m4s') || first.endsWith('.mp4') || first.endsWith('.cmfv')) {
    return { mime: 'video/mp4', ext: 'mp4' };
  }
  if (first.endsWith('.aac')) return { mime: 'audio/aac', ext: 'aac' };
  if (first.endsWith('.mp3')) return { mime: 'audio/mpeg', ext: 'mp3' };
  return { mime: 'video/mp2t', ext: 'ts' };
}

/** `#EXT-X-KEY` and friends carry comma-separated KEY=VALUE, values quoted. */
export function parseAttributes(text) {
  const out = {};
  // Split on commas that are not inside quotes.
  const parts = String(text || '').match(/(?:[^,"]|"[^"]*")+/g) || [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** An IV written as 0x…, or the media sequence number when none was given. */
export function ivFor(encryption, sequence) {
  const bytes = new Uint8Array(16);
  const written = String(encryption?.iv || '');
  if (/^0x[0-9a-f]+$/i.test(written)) {
    const hex = written.slice(2).padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }
  // Big-endian sequence number in the low 8 bytes, per RFC 8216 §5.2.
  let value = BigInt(Math.max(0, Number(sequence) || 0));
  for (let i = 15; i >= 8 && value > 0n; i -= 1) {
    bytes[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

export function resolveUrl(reference, baseUrl) {
  try {
    return new URL(reference, baseUrl).href;
  } catch {
    return String(reference || '');
  }
}

function dimensionsFrom(resolution) {
  const match = /^(\d+)x(\d+)$/i.exec(String(resolution || '').trim());
  if (!match) return {};
  return { width: Number(match[1]), height: Number(match[2]) };
}
