// node test/run.mjs — every suite, one exit code.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

const suites = [
  // parse first: a syntax error makes every other failure noise.
  { file: 'parse.mjs', flags: ['--experimental-vm-modules'] },
  { file: 'boot.test.mjs' },
  { file: 'archive.test.mjs' },
  { file: 'rules.test.mjs' },
  { file: 'blocklist.test.mjs' },
  { file: 'hls.test.mjs' },
  { file: 'join.test.mjs' },
  { file: 'manifest.test.mjs' },
];

let failed = false;
for (const { file, flags = [] } of suites) {
  process.stdout.write(`${file.padEnd(20)} `);
  const run = spawnSync(process.execPath, [...flags, join(here, file)], { encoding: 'utf8' });
  process.stdout.write(run.stdout || '');
  // Node prints an experimental-feature warning to stderr; only show stderr
  // when the suite actually failed.
  if (run.status !== 0) {
    failed = true;
    if (!run.stdout) process.stdout.write(run.stderr || '\n');
    else process.stdout.write(run.stderr || '');
  }
}
process.exit(failed ? 1 : 0);
