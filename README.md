# Archivist

[![version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbenjaminarthurt%2Farchivist%2Fmain%2Fmanifest.json&query=%24.version&label=version&color=3b7dd8)](manifest.json)
[![license](https://img.shields.io/github/license/benjaminarthurt/archivist?color=3b7dd8)](LICENSE)

Save what a web page loads, as you browse it, straight to disk. Images over a
size you choose, audio, video — including HLS streams, which arrive as hundreds
of fragments and come out as one file. Written to your Downloads folder, sorted
by host, with a manifest in each folder saying what came from where.

It lives in Chrome's side panel, so it is beside the page rather than in front
of it, and it needs no access to the site beyond what your browser already has.

Underneath is a network rail: every connection the tab makes, with filters and
a full request detail view. That is where you look when something was **not**
saved — which type it arrived as, what MIME the server claimed, whether it came
from the cache. It sits in a drawer at the foot of the panel.

Two capture modes:

- **Shallow** (default, always on) — `webRequest` observation. Costs nothing, the
  page cannot tell, works on every tab at once. Request metadata only.
- **Deep** (opt-in, one tab at a time) — attaches `chrome.debugger`, so you get
  everything the Network tab gets: response bodies, real transfer sizes, the full
  DNS/connect/TLS timing breakdown, and WebSocket frames. The price is Chrome's
  "Archivist is debugging this browser" banner, and DevTools cannot attach to
  that tab while it is on.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. **Load unpacked** → select this folder.
4. Click the extension's toolbar icon to open the panel.

Chrome 116 or newer (the side panel API).

Chrome will list "Access the page debugger backend" among the permissions — that
is the `debugger` permission deep capture needs. Nothing attaches until you press
**Deep** on a tab.

To move the panel to the left edge: right-click the side panel's toolbar icon →
**Show on left**.

## Using it

The panel is the archive: the **Saved** gallery and the **Rules** that fill it.
The network rail lives behind the strip at the foot — click it, or **Open the
rail** at the bottom of Rules, and it opens below the archive page. `Esc` closes
the request detail, then the drawer.

The strip is also a readout while it is shut: how many requests the tab has
made, how many survive the current filter, and a dot when deep capture is on.

### The rail

**Filter chips** — click a type to show only that type. Click it again to clear.
Ctrl/Cmd-click to build a multi-type selection.

**Filter box** — plain text matches anywhere in the URL. These prefixes narrow it:

| Token | Matches |
| --- | --- |
| `status:404` | that exact status |
| `status:4xx` | any status in the class |
| `method:post` | the HTTP method |
| `domain:cdn` · `host:cdn` | substring of the host |
| `mime:json` | substring of the Content-Type |
| `type:xmlhttprequest` | the raw Chrome resource type |
| `kind:fetch` | the chip bucket |
| `scheme:wss` | the URL scheme |
| `-analytics` | leading `-` negates any token |

Tokens combine with AND: `method:post -analytics status:5xx`.

**Toolbar** — *Rec* pauses and resumes capture. *Clear* empties the log for the
current tab. *Follow* switches to *Pinned*, which keeps the rail on one tab while
you work in another. *Deep* turns deep capture on for the current tab. *Export*
copies everything currently visible as JSON.

**Deep capture** — press *Deep*, then reload: it can only see requests that start
after it attaches. A 🔬 appears next to the tab name while it is on. It detaches
when you press *Deep* again, when the tab closes, when you open DevTools on that
tab, and when you close the panel. Response bodies are fetched on demand when you
open the *Body* tab, because Chrome drops them from its buffer on navigation —
if you wait too long you get an error there rather than stale content.

**Detail view** — click a row for *General*, *Request*, *Response*, *Body* and
*Timing*. *URL* and *cURL* copy the request; cURL includes the captured headers
and the request body, so it replays in a terminal. JSON bodies are pretty-printed;
WebSocket connections show their frames under *Body*, newest first.

By default the log clears on each top-level navigation. Flip that in
`src/service-worker.js` (`preserveLog`) if you want it to survive reloads.

## What it can and cannot see

| | Shallow (`webRequest`) | Deep (`chrome.debugger`) |
| --- | --- | --- |
| URL, method, type, status | yes | yes |
| Request and response headers | yes | yes, as sent on the wire |
| Request payload | yes | yes |
| Size | `Content-Length` only, `—` when absent | real bytes transferred |
| Timing | stalled / waiting / download | DNS, connect, TLS, send, wait, download |
| Protocol, remote IP and port, TLS | no | yes |
| Response body | no | yes, fetched on demand |
| WebSocket frames | handshake only | every frame |
| Tabs covered | all of them | one at a time, opt-in |
| Visible to you | nothing | "being debugged" banner |
| Blocks DevTools | no | yes, on that tab |

Neither mode sees requests with no tab behind them — service workers, prerenders
and other extensions' traffic are filtered out.

## Archiving

The archive view is the panel. It opens on **Saved** — the gallery of what you
already have — with **Rules** alongside, which is where you decide what gets
kept. Turn archiving on, add a rule or two, and anything the page loads that
matches gets written under your Downloads folder as:

```
Downloads/<folder>/<host>/<rule subfolder>/<the URL's own path>
```

Archiving does not need deep capture. The extension re-requests the URL from an
offscreen document using the page's own cookies and `cache: 'force-cache'`, so a
resource the page just loaded normally comes straight back out of the HTTP cache.
If that request is refused, and deep capture happens to be on for the tab, the
archiver falls back to the bytes Chrome already handed the page.

### Worked example: pulling your own content off a site you can no longer edit

1. Open the site in a tab and open the panel.
2. **Rules** → **+ Images ≥ 200px**, **+ Audio**, **+ Video ≥ 200px**.
3. Leave the scope on **This tab only** and switch **Archiving on**.
4. Browse the site normally — open each gallery, play each clip, scroll to the
   bottom of long pages. For video and audio, tick **Save video and audio when
   they start** first, or you will have to watch each one to the end.
5. Watch *Activity* fill in. Files land in `Downloads/archivist/<host>/…`.
6. Open the **Saved** tab to see what you actually got — a gallery of
   thumbnails; click one to preview it and read its details.
7. Press **manifest** on the host heading to drop an inventory into the folder.

If entries come back `failed`, press **Deep** as well and reload. Deep capture
holds the bytes the page itself received, which gets past servers that refuse a
second request; files saved that way are marked `via deep` in the log.

Step 4 is the one that matters: the archiver only sees what the page actually
requests. Lazy-loaded images that never scroll into view are never fetched, so
they are never archived.

### The Saved tab

A gallery of what you kept, grouped by host, newest first. Every file the
archiver writes is recorded in `chrome.storage.local`, so it survives the
service worker being evicted and the browser being restarted — *Activity* only
covers the current session, which is why it says so.

Each tile is a thumbnail of the bytes that were actually written, never a
re-request of the site. A tile that plays carries a small ▶ or ♪ badge, one that
failed is outlined in red, and hovering gives the name, size and age.

**Click a tile to open that file.** You get a preview of the saved bytes —
images shown, video and audio with controls — the measurements, the rule that
caught it, where it came from, and these:

| Button | Does |
| --- | --- |
| **Open** | Opens the file in whatever your system uses for it |
| **Folder** | Shows the file in its folder |
| **Copy URL** | Copies the address it was archived from |
| **Forget** | Drops it from the gallery. The file stays on disk. |

Above the gallery: a filter box matching filename, host and rule, **Copy list**
(the visible files as TSV, an inventory of what you pulled down), **Clear list**
(empties the gallery, keeps the files), **Downloads** (opens the folder), and
**manifest** on each host heading.

#### Previews need one permission you have to grant by hand

Previews read the file back off disk through a `file://` URL, and Chrome will
not let an extension do that until you allow it: open `chrome://extensions`,
click **Details** on this extension, and turn on **Allow access to file URLs**.

Without it the preview area says so and falls back to the stored thumbnail —
**Open** still works, because that hands the file to your operating system
rather than reading it here. Reading the file back is deliberate: the site the
archive came from may be gone, may refuse a second request, or may have changed
since. The preview shows what you have, not what the site would serve now.

A file you have since deleted says so rather than previewing nothing, because
Chrome is asked whether it still exists first.

Thumbnails are 72 px JPEGs of about 1 kB, kept for the newest 120 files; older
tiles fall back to a type glyph but keep everything else. The gallery itself
holds the last 500 files.

#### The per-host manifest

Each host's folder keeps an `archivist-manifest.json`, so it documents itself
long after the extension and this list are gone:

```
Downloads/archivist/birds.example.org/
├── archivist-manifest.json
├── audio/calls/song-thrush.mp3
├── images/photos/greenfinch-2011.jpg
└── video/feeder-cam.mp4
```

Each entry records the URL it came from, the rule that caught it, the MIME type,
the byte count, dimensions or duration, and when it was saved — plus `via: deep`
if the file had to be salvaged from the page's own bytes.

**It is kept current for you.** While *Keep a manifest in each folder* is on
(the checkbox under the destination, on by default), the worker rewrites a
host's manifest a few seconds after that host stops producing files, and the
write shows up in *Activity* as `≡`. **manifest** on a host heading in the Saved
tab writes one on demand — useful after clearing rows, or with the automatic
writes switched off.

The timing is deliberately lazy, because every rewrite is another download:

- A host is written out **15 seconds after its last file**, so a page loading
  thirty images produces one manifest, not thirty.
- A host that never goes quiet is written anyway **every 90 seconds**, so a long
  crawl cannot leave the manifest stale for the whole session.
- Anything still waiting is **flushed when you close the panel** and when you
  switch archiving off — the worker goes idle shortly after, and a pending timer
  would go with it.

However it is written, by hand or on a timer:

- It covers the **whole host**, not just the rows the filter is showing. An
  inventory of a folder has to describe the folder.
- Writing it again **overwrites** the old one rather than leaving
  `archivist-manifest (1).json`.
- A file saved before you changed the destination folder is listed by its full
  path under Downloads instead of a path relative to the manifest.
- A download Chrome reported as interrupted is **listed but not counted**, with
  its error. The header's `files` and `bytes` describe what should actually be
  in the folder; `interrupted` says how many are not.

### Video and audio that stream

A `<video>` or `<audio>` element does not fetch a file and wait. It asks for a
byte range and keeps the response open, pulling more as it plays — so the
request only *completes* when playback reaches the end. An archiver that waits
for completion therefore saves a video at the moment you finish watching it,
and never if you stop halfway.

Tick **Save video and audio when they start** in the Rules tab and the archiver
acts on the response headers instead, fetching the whole file itself as soon as
playback begins. The rule still decides whether to keep it: the file is
measured once the bytes are in hand, so a size or length floor applies to the
real file rather than the first few seconds.

What it costs, and what it cannot do:

- **It downloads the file even if you stop after a second.** That is the point
  of the option, but on a page full of autoplaying video it is a lot of
  traffic. Leave it off unless you are archiving.
- It fetches **separately from the page**, so for a moment the same video is
  coming down twice. The eager fetch skips the HTTP cache on purpose — the
  cache only holds the part you have watched.
- A size rule is judged on the **whole file** where the server states it in
  `Content-Range`, not on the first range the player asked for. Where the
  server will not say, the check waits for the real bytes.
- **Segmented video (HLS, DASH) is a different problem.** Those arrive as
  hundreds of small `.ts` or `.m4s` requests that each complete normally, so
  they are archived already — but as fragments. Nothing here reassembles them
  into a playable file; you would need ffmpeg and the playlist.

### Images delivered as blob URLs

Some sites do not put an image's address in the `<img>` tag. They fetch the
bytes with a script and hand them over as a `blob:` URL, so the rail shows two
rows for one picture:

| Row | URL | Type | Has the bytes? |
| --- | --- | --- | --- |
| the `<img>` load | `blob:https://site/23984239…` | img | no address to fetch |
| the real request | `https://cdn3.site/…/9777.jpeg?Signature=…` | fetch | yes |

The archiver saves the second one. It matches an *Images* rule even though its
type is `fetch`, because the rule is judged on the response's `Content-Type`
as well as on how the request was made. The `blob:` row is logged as skipped,
not saved — a blob URL belongs to the page that made it and cannot be fetched
from anywhere else, and saving both would write every picture twice.

Two consequences worth knowing:

- **Signing parameters are stripped from filenames.** A CDN that signs each URL
  hands you a different `Signature` and `Expires` every visit; folding those
  into the name would save the same picture again each time. `?w=200` and
  friends still separate variants.
- **A blob URL is new on every page load**, so the "already archived this
  session" check cannot recognise one. Deduplication relies on the real
  request's URL, which is why the archiver prefers it.

### HLS: video served as a playlist

Adaptive streaming does not send a video file. It sends an `.m3u8` playlist —
a text index — and the picture arrives as a few hundred separate segment
requests. Neither is archivable on its own: the playlist is a few hundred bytes
of text, and a segment is four seconds of video that no player will open.

So a playlist is treated as the unit of work. When one matches a rule, the
archiver fetches it, follows a master playlist to its **highest-resolution
variant**, fetches every segment that variant names, and writes them as one
file:

- **MPEG-TS** segments join into a `.ts`.
- **fMP4** segments join into an `.mp4`, with the `#EXT-X-MAP` init segment in
  front — which is exactly what the browser's own streaming buffer is fed, so a
  plain concatenation plays.
- **AES-128** encrypted segments are decrypted on the way through, with the key
  fetched once however many segments use it.

The file is named for what was written, not for what was requested:
`9566.m3u8` becomes `9566.mp4`.

Each segment becomes a Blob as it arrives rather than being held as an array
of bytes, so Chrome can page a long video to disk instead of keeping all of it
in the offscreen document's heap. That is what makes a multi-hour archive
reasonable rather than a way to run the tab out of memory.

While the join runs, the Activity log reports progress at quarters, and the
segments the page pulls for itself are skipped — saving those as well would
litter the folder with hundreds of unplayable fragments. That skip is logged
once per stream.

**What it will not do:**

- **`SAMPLE-AES` is refused.** It encrypts inside the elementary stream, so
  joining the parts would produce a file nothing can play. A refusal with a
  reason beats a corrupt archive.
- **A missing segment fails the whole job.** One absent segment is a hole in
  the middle of the video; the archiver says which one rather than writing a
  file that silently skips a few seconds.
- **A live stream gives you only its current window.** What is listed is what
  can be had, and the saved file is marked *still being written*.
- **Ceilings apply:** 20,000 segments (around 22 hours at the usual four
  seconds each) and 4 GB. Past either, the job stops and says so. The segment
  count is checked before anything is fetched, so that refusal is free; the
  size is checked as the bytes arrive.
- **Seeking may want a remux.** A joined `.ts` plays, but players differ on
  seeking within one. `ffmpeg -i saved.ts -c copy saved.mp4` fixes it without
  re-encoding.

### Never archiving certain hosts

Rules say what is worth keeping. The **Blocked** tab says what is never worth
keeping, whatever a rule matches — a sprite CDN, a font host, an analytics
endpoint. One pattern per line:

```
*.gstatic.com
analytics.example.com
*/tracking/*
https://cdn.x.test/sprites/*
```

`*` stands for any run of characters. **A pattern with a `/` in it is matched
against the whole URL; one without is matched against the hostname.**

| Pattern | Matches |
| --- | --- |
| `*.gstatic.com` | that host and anything under it, `gstatic.com` included |
| `analytics.example.com` | that host exactly, not its subdomains |
| `*/tracking/*` | any URL with `/tracking/` in its path |
| `https://cdn.x.test/sprites/*` | one folder on one host |
| `# a note` | ignored, so you can annotate the list |

Patterns are anchored at both ends, so `*.gstatic.com` does not match
`notgstatic.com` or `gstatic.com.example.net`. A host pattern looks only at the
hostname, so a URL that merely *mentions* a blocked host in its query string is
not blocked.

Blocking happens before any rule, so a blocked URL is never fetched, measured
or recorded — it costs nothing. Each pattern is reported in *Activity* once per
host rather than once per request, because a sprite CDN can be several hundred
requests on a single page.

Two things it deliberately does not do:

- **It does not hide anything from the rail.** The rail shows every connection
  the tab makes; blocking is about archiving only.
- **It does not reach inside an HLS join.** A playlist is one file: if the
  playlist is blocked, nothing is fetched, but blocking a segment host while
  allowing the playlist would only produce a video with holes in it, so the
  join ignores the list once it has started.

### Rule fields

| Field | Effect |
| --- | --- |
| Types | Which filter buckets to consider. None selected means any type. |
| URL has / URL lacks | Plain substring, case-insensitive. |
| MIME has | Substring of the Content-Type — `audio`, `video`, `image/png`. |
| Min kB | Floor on actual bytes received. |
| Min px | Floor on the **larger** of width and height, so 300×150 passes "≥ 200". Images and video. |
| Min secs | Floor on duration. Audio and video. |
| Subfolder | Extra folder under the host, so rules keep their output apart. |

Rules are tried in order and the **first match wins**, so a file lands in exactly
one place. A rule with Min px or Min secs needs the bytes before it can decide,
so those files are fetched and measured first; anything that fails the check is
discarded without being saved.

### Things to know

- **Downloads only.** An extension cannot write anywhere else, so everything
  lands under your Downloads folder. Point the folder field somewhere tidy.
- **Chrome's download bubble will pop up** as files arrive. There is no API to
  suppress it. Archiving a large gallery is noisy.
- **A server that checks `Referer` can refuse the re-request.** With deep
  capture on for that tab the archiver salvages the file from the page's own
  bytes and marks it `via deep`; with deep capture off the entry fails and the
  log says so. Bodies over 24 MB are too large to relay that way — they cross
  two message boundaries as base64 — so very large video still needs the
  re-request to succeed.
- **A failed entry is retried** the next time the page loads it, so turning deep
  capture on and reloading picks up what the first pass missed.
- **Each URL is archived once per browser session.** *Reset seen* clears that
  memory if you want another copy.
- **Streamed video needs the option above.** Without it a video is only saved
  if its request completes, which means watching to the end.
- Only 2xx responses with a body are considered — redirects, errors and 304s
  are skipped.
- Archiving runs in the service worker, which stays alive while the rail is
  open. Keep the panel open while you browse.

## Layout

```
CHANGELOG.md             what changed, and which reloads need a new permission
manifest.json            MV3 manifest; side panel, webRequest, debugger
src/service-worker.js    wiring — lifecycle and the panel port, nothing else
src/store.js             the per-tab log, fan-out to panels, session checkpoints
src/shallow.js           webRequest collector (default)
src/deep.js              chrome.debugger collector (opt-in, per tab)
src/kinds.js             resourceType → filter bucket, for both protocols
src/media.js             Content-Range totals, and what counts as streamed
src/hls.js               .m3u8 parsing: variants, segments, keys, containers
src/blocklist.js         never-archive patterns, and what they match
src/archive.js           rule matching, queueing, dedupe, the download call
src/rules.js             rule shape, presets, two-phase matching
src/naming.js            URL → a safe path under Downloads
src/history.js           what landed on disk, and the manifest it builds
src/manifest.js          when to rewrite a host's manifest, and doing it
src/offscreen-host.js    talking to offscreen/, and holding its blob URLs
offscreen/               fetches, measures and holds bytes; the worker cannot
panel/panel.html         rail markup
panel/panel.css          dense two-line rows, light and dark
panel/panel.js           rendering, filtering, detail view, copy helpers
panel/archive.js         the rules editor, activity log and Saved gallery
dev/serve.js             serves the real panel against a faked chrome API
dev/harness.html         that fake API, plus a page's worth of sample traffic
test/run.mjs             every suite, one exit code
test/parse.mjs           every shipped file parses as a module
test/boot.test.mjs       the service worker survives being loaded
test/archive.test.mjs    a request in, a file out of chrome.downloads
test/rules.test.mjs      rule matching, filenames, history, manifest contents
test/blocklist.test.mjs  the never-archive patterns, mostly the false positives
test/hls.test.mjs        the playlist parser, on text alone
test/join.test.mjs       the HLS join: ordering, decryption, the refusals
test/manifest.test.mjs   when the automatic manifest writer fires
```

Both collectors write into the same store and produce the same entry shape, so
the panel does not care which one filled a row; `src/shallow.js` stands down for
any tab `src/deep.js` has attached, which is what keeps rows from appearing twice.

Archiving splits across the process boundary because an MV3 service worker
cannot create blob URLs and has no DOM to decode an image or read a media
file's duration. The worker decides what to keep; `offscreen/` fetches,
measures and hands back a blob URL for `chrome.downloads` to write.

Run the tests with `node test/run.mjs` — no dependencies.

Two of those suites exist because of bugs that shipped:

- `test/parse.mjs` — `node --check file.js` parses a `.js` file as a classic
  script, so module syntax and a string literal broken across lines can pass
  it. This parses each file as a real module (`vm.SourceTextModule`) instead.
- `test/boot.test.mjs` — a refactor deleted a function the worker still
  referenced. The file parsed, no unit test imported it, and Chrome only said
  *Service worker registration failed* on reload. This imports the worker
  against a stubbed Chrome, so that becomes a test failure.

### Looking at the panel without installing it

```powershell
node dev/serve.js
```

Then open `http://localhost:4321/`. That serves the **real** `panel/` files
against a faked `chrome` API with a page's worth of sample traffic, a few
archived files with thumbnails, and stubs for `chrome.downloads`. The panel is
then an ordinary page: resizable, inspectable, screenshotable, and it reloads
as fast as you can save a file.

This is for *looking* at the panel, not for proving the extension works — there
is no service worker, no `webRequest` and no debugger behind it, and previews
fall back to their "cannot read the file" state because a page served over HTTP
may not load `file://` URLs. `node test/run.mjs` is the check that runs the
real code.

It is worth the eleven files it costs. Every one of these was invisible in the
source and obvious on screen: timing bars rendering full width (inline `<span>`
ignores `height`), the search field painting light-on-dark (`color-scheme`
undeclared), rows never showing the HTTP method, and the Saved toolbar staying
put in the item view (an author `display: flex` overrides the browser's rule
for `[hidden]`).

The worker keeps the last 2000 requests per tab in memory. While the panel is
open its port keeps the worker alive; when you close it the log is checkpointed
into `chrome.storage.session`, so reopening the panel still shows recent traffic.

## Licence

MIT — see [LICENSE](LICENSE).
