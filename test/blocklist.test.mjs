// The blocklist matcher.
//
// This decides what is never archived, so its failure modes are asymmetric:
// a pattern that matches too little costs a junk file, but one that matches
// too much silently loses content the user wanted. Most of what is here is
// about the second kind.

import assert from 'node:assert/strict';
import {
  blockedBy,
  compileBlocklist,
  compilePattern,
  describePattern,
  splitPatterns,
} from '../src/blocklist.js';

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

const list = (...patterns) => compileBlocklist(patterns);

// ---- host patterns --------------------------------------------------------

check('a wildcard subdomain blocks the subdomains', () => {
  const blocked = list('*.gstatic.com');
  assert.equal(blockedBy('https://fonts.gstatic.com/s/a.woff2', blocked), '*.gstatic.com');
  assert.equal(blockedBy('https://www.gstatic.com/x.png', blocked), '*.gstatic.com');
  assert.equal(blockedBy('https://a.b.c.gstatic.com/x.png', blocked), '*.gstatic.com');
});

check('a wildcard subdomain blocks the bare domain too', () => {
  // Somebody blocking *.gstatic.com means gstatic.com as well.
  assert.equal(blockedBy('https://gstatic.com/x.png', list('*.gstatic.com')), '*.gstatic.com');
});

check('a host pattern is anchored at both ends', () => {
  const blocked = list('*.gstatic.com');
  // The failure that matters: a lookalike host swallowed by a loose match.
  assert.equal(blockedBy('https://notgstatic.com/x.png', blocked), undefined);
  assert.equal(blockedBy('https://gstatic.com.evil.test/x.png', blocked), undefined);
  assert.equal(blockedBy('https://mygstatic.com/x.png', blocked), undefined);
});

check('a host pattern does not look at the rest of the URL', () => {
  // A query string naming the host must not block an unrelated site.
  const blocked = list('*.gstatic.com');
  assert.equal(blockedBy('https://birds.example.org/p?from=fonts.gstatic.com', blocked), undefined);
  assert.equal(blockedBy('https://birds.example.org/gstatic.com/finch.jpg', blocked), undefined);
});

check('a bare host blocks that host and not its subdomains', () => {
  const blocked = list('ads.example.net');
  assert.equal(blockedBy('https://ads.example.net/a.gif', blocked), 'ads.example.net');
  assert.equal(blockedBy('https://sub.ads.example.net/a.gif', blocked), undefined);
});

check('matching ignores case', () => {
  assert.equal(blockedBy('https://FONTS.GSTATIC.COM/a', list('*.gstatic.com')), '*.gstatic.com');
  assert.equal(blockedBy('https://fonts.gstatic.com/a', list('*.GSTATIC.COM')), '*.GSTATIC.COM');
});

// ---- URL patterns ---------------------------------------------------------

check('a pattern with a path is matched against the whole URL', () => {
  const blocked = list('*/tracking/*');
  assert.equal(blockedBy('https://site.test/tracking/px.gif', blocked), '*/tracking/*');
  assert.equal(blockedBy('https://other.test/a/tracking/b.gif', blocked), '*/tracking/*');
  assert.equal(blockedBy('https://site.test/photos/finch.jpg', blocked), undefined);
});

check('a full URL pattern pins host and folder', () => {
  const blocked = list('https://cdn.x.test/sprites/*');
  assert.equal(blockedBy('https://cdn.x.test/sprites/ui.png', blocked), 'https://cdn.x.test/sprites/*');
  assert.equal(blockedBy('https://cdn.x.test/photos/real.jpg', blocked), undefined);
  assert.equal(blockedBy('https://other.test/sprites/ui.png', blocked), undefined);
});

check('a URL pattern written without a scheme still matches', () => {
  const blocked = list('cdn.x.test/sprites/*');
  assert.equal(blockedBy('https://cdn.x.test/sprites/ui.png', blocked), 'cdn.x.test/sprites/*');
  assert.equal(blockedBy('http://cdn.x.test/sprites/ui.png', blocked), 'cdn.x.test/sprites/*');
});

check('a URL pattern covers the query string', () => {
  const blocked = list('*/px?*');
  assert.equal(blockedBy('https://t.test/px?id=1', blocked), '*/px?*');
});

// ---- the list itself ------------------------------------------------------

check('the first matching pattern is the one reported', () => {
  const blocked = list('*.gstatic.com', '*/fonts/*');
  assert.equal(blockedBy('https://fonts.gstatic.com/fonts/a.woff2', blocked), '*.gstatic.com');
});

check('an empty list blocks nothing', () => {
  assert.equal(blockedBy('https://anything.test/a', []), undefined);
  assert.equal(blockedBy('https://anything.test/a', compileBlocklist([])), undefined);
  assert.equal(blockedBy('https://anything.test/a', undefined), undefined);
});

check('blank lines and comments are dropped, not matched', () => {
  const blocked = compileBlocklist(['', '   ', '# a note about gstatic', '*.gstatic.com']);
  assert.equal(blocked.length, 1);
  assert.equal(blockedBy('https://fonts.gstatic.com/a', blocked), '*.gstatic.com');
});

check('a list is read from lines as well as from an array', () => {
  assert.deepEqual(splitPatterns('a.test\n\n  b.test  \r\nc.test'), ['a.test', 'b.test', 'c.test']);
  assert.equal(compileBlocklist('*.gstatic.com\nads.test').length, 2);
});

check('regex characters in a pattern are literal', () => {
  // Someone pasting a URL with a + or ( in it must not get a regex.
  const blocked = list('cdn.test/a+b/*');
  assert.equal(blockedBy('https://cdn.test/a+b/x.png', blocked), 'cdn.test/a+b/*');
  assert.equal(blockedBy('https://cdn.test/aaab/x.png', blocked), undefined);
  // A dot is a dot, not any character.
  assert.equal(blockedBy('https://cdnxtest/a', list('cdn.test')), undefined);
});

check('a lone star blocks everything, which is at least predictable', () => {
  assert.equal(blockedBy('https://anything.test/a', list('*')), '*');
});

check('a URL with no host is only reachable by a URL pattern', () => {
  const byHost = list('*.gstatic.com');
  assert.equal(blockedBy('blob:https://x.test/abc', byHost), undefined);
  assert.equal(blockedBy('blob:https://x.test/abc', list('blob:*')), undefined, 'blob: has no path');
  assert.equal(blockedBy('blob:https://x.test/abc', list('*/abc')), '*/abc');
});

check('rubbish does not become a pattern', () => {
  assert.equal(compilePattern(''), null);
  assert.equal(compilePattern('   '), null);
  assert.equal(compilePattern('# comment'), null);
  assert.equal(compilePattern(undefined), null);
});

// ---- what the panel shows -------------------------------------------------

check('a pattern describes what it will be matched against', () => {
  assert.match(describePattern('*.gstatic.com'), /^host matches/);
  assert.match(describePattern('*/tracking/*'), /^URL matches/);
  assert.match(describePattern('https://x.test/a/*'), /^URL matches/);
  assert.equal(describePattern('  '), undefined);
});

console.log(`${passed} passed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
