// node dev/serve.js — the panel, in an ordinary tab, without installing it.
//
// Chrome's side panel is awkward to inspect: no stable URL, and reloading the
// extension to see a CSS change is slow. This serves the *real* panel files
// against a faked `chrome` API (dev/harness.html) so the panel can be opened,
// measured and screenshotted like any page.
//
// It is for looking at the panel, not for proving the extension works — there
// is no service worker, no webRequest, and no debugger here. `node test/run.mjs`
// is the check that runs the real code.
//
//   node dev/serve.js          → http://localhost:4321/
//   node dev/serve.js 5000     → another port, if 4321 is taken

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HARNESS = path.join(__dirname, 'harness.html');
const PORT = Number(process.argv[2] || process.env.PORT || 4321);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

http
  .createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    const file =
      url === '/' || url === '/harness.html'
        ? HARNESS
        : path.resolve(path.join(ROOT, url));

    // Resolve both sides: on Windows path.join gives backslashes, and a
    // startsWith against a forward-slash root silently refuses everything.
    if (file !== HARNESS && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403).end('outside the project');
      return;
    }

    fs.readFile(file, (error, body) => {
      if (error) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        // Always serve the file on disk; a cached panel.js wastes an afternoon.
        'cache-control': 'no-store',
      });
      res.end(body);
    });
  })
  .listen(PORT, () => {
    console.log(`panel harness on http://localhost:${PORT}/`);
  });
