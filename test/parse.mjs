// Every shipped file has to parse as an ES module.
//
// `node --check file.js` is not this check: it parses a .js file as a classic
// script, so module syntax and a string literal broken across lines can slip
// past it. vm.SourceTextModule parses without evaluating, so this says exactly
// one thing — the file is valid module syntax — and nothing about whether it
// runs. test/boot.test.mjs is what actually loads the worker.
//
// Needs --experimental-vm-modules; test/run.mjs passes it.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import vm from 'node:vm';

if (typeof vm.SourceTextModule !== 'function') {
  console.log('0 parsed, 1 failed');
  console.log('  FAIL run this with --experimental-vm-modules (use test/run.mjs)');
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['src', 'panel', 'offscreen', 'test'];

let checked = 0;
const fails = [];

for (const dir of dirs) {
  for (const name of readdirSync(join(root, dir))) {
    if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue;
    const file = `${dir}/${name}`;
    try {
      // Constructing it parses the source; it is never linked or evaluated.
      new vm.SourceTextModule(readFileSync(join(root, file), 'utf8'), { identifier: file });
      checked += 1;
    } catch (error) {
      fails.push(`${file}: ${error.message}`);
    }
  }
}

console.log(`${checked} parsed, ${fails.length} failed`);
for (const line of fails) console.log('  FAIL ' + line);
process.exit(fails.length ? 1 : 0);
