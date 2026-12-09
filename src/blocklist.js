// The blocklist: URLs never to archive, whatever the rules say.
//
// Rules describe what is worth keeping. This describes what is never worth
// keeping no matter how well it matches — a CDN of interface sprites, an
// analytics endpoint, a font host. It is checked before any rule, so a blocked
// URL costs nothing: no fetch, no measurement, no entry in the Saved list.
//
// Deliberately separate from rules rather than a per-rule exclusion. A rule's
// `urlExcludes` has to be repeated in every rule; this is said once and holds
// everywhere, which is what "never archive this" means.

/**
 * One pattern as written, as a matcher.
 *
 * `*` stands for any run of characters. What the pattern is matched against
 * depends on whether it names a path:
 *
 *   *.gstatic.com        → the hostname
 *   gstatic.com          → the hostname, exactly
 *   *.example.com/ads/*  → the whole URL
 *   https://x.test/*     → the whole URL
 *
 * A pattern beginning `*.` also matches the bare domain, because someone who
 * blocks `*.gstatic.com` means gstatic.com too.
 */
export function compilePattern(pattern) {
  const text = String(pattern ?? '').trim();
  if (!text || text.startsWith('#')) return null;

  // A pattern that names a path is about the whole URL; one that does not is
  // about the host. Checking for '/' after any scheme keeps "https://x" whole.
  const withoutScheme = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const scope = withoutScheme.includes('/') ? 'url' : 'host';

  const sources = [globToSource(text)];
  if (text.startsWith('*.')) sources.push(globToSource(text.slice(2)));

  let test;
  try {
    test = new RegExp(`^(?:${sources.join('|')})$`, 'i');
  } catch {
    return null;
  }
  return { pattern: text, scope, test };
}

/** Every usable pattern in a list, with the unusable ones dropped. */
export function compileBlocklist(patterns) {
  const list = Array.isArray(patterns) ? patterns : splitPatterns(patterns);
  return list.map(compilePattern).filter(Boolean);
}

/** One pattern per line, which is how the panel's box is read. */
export function splitPatterns(text) {
  return String(text ?? '')
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Which pattern blocks this URL, or undefined. The pattern is returned rather
 * than a boolean so the log can say which line of the list did it.
 */
export function blockedBy(url, compiled) {
  if (!compiled?.length) return undefined;
  const text = String(url ?? '');
  let host;
  try {
    host = new URL(text).hostname;
  } catch {
    // A blob: or data: URL has no host. Only a whole-URL pattern can name one.
    host = '';
  }
  for (const entry of compiled) {
    if (entry.scope === 'host') {
      if (host && entry.test.test(host)) return entry.pattern;
      continue;
    }
    // Whole-URL patterns are written without a scheme as often as with one,
    // so both forms are tried.
    if (entry.test.test(text) || entry.test.test(stripScheme(text))) return entry.pattern;
  }
  return undefined;
}

/** A line the panel can show under the box, saying what a pattern will do. */
export function describePattern(pattern) {
  const compiled = compilePattern(pattern);
  if (!compiled) return undefined;
  return compiled.scope === 'host'
    ? `host matches ${compiled.pattern}`
    : `URL matches ${compiled.pattern}`;
}

function globToSource(glob) {
  return String(glob)
    .replace(/[.*+?^${}()|[\]\\]/g, (character) => (character === '*' ? '\u0000' : `\\${character}`))
    .split('\u0000')
    .join('.*');
}

function stripScheme(url) {
  return String(url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
}
