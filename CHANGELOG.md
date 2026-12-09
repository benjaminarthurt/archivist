# Changelog

Versions here are the `version` field in `manifest.json`, which is what Chrome
shows on the extension's card. Bump it with any change you will reload for —
the number on the card is the quickest way to tell whether the reload took.

## 0.5.0

### A blocklist

A **Blocked** tab, beside Saved and Rules: patterns that are never archived
whatever a rule matches. One per line.

```
*.gstatic.com
analytics.example.com
*/tracking/*
```

`*` stands for any run of characters. A pattern containing `/` is matched
against the whole URL; one without is matched against the hostname. A pattern
beginning `*.` covers the bare domain too, because blocking `*.gstatic.com`
means `gstatic.com` as well. Lines starting `#` are notes.

- Checked before any rule, so a blocked URL is never fetched, measured or
  recorded. On a page pulling three hundred sprites that is three hundred
  requests not made.
- Patterns are anchored, so `*.gstatic.com` does not match `notgstatic.com` or
  `gstatic.com.example.net`, and a host pattern looks only at the hostname —
  a URL that mentions a blocked host in its query string is not blocked.
- Reported in *Activity* once per pattern and host, not once per request.
- Applies to eager media and to HLS playlists as well as ordinary responses.
- It does not filter the rail, which still shows every connection; and it does
  not reach inside an HLS join, where a half-blocked playlist would only yield
  a video with holes in it.

This is a separate list rather than a per-rule exclusion because `urlExcludes`
has to be repeated in every rule, and "never archive this" is said once.

### Fixes

- The Blocked tab's warning about a pattern that matches everything could never
  fire: the list it checked held the raw lines rather than the compiled
  patterns, so the property it read was always undefined. The pattern count was
  right either way, which is what hid it. Caught by looking at the panel, not
  by a test — the panel's rendering has none.

## 0.4.0

**Renamed to Archivist**, and the panel turned around to match. Archiving
started as a feature of a network inspector and became the point of the thing,
so the layout now says so.

### The panel is the archive

- The archive view is no longer an overlay behind an **Arch** button. It is the
  page, and it opens on **Saved** — the gallery of what you have — with
  **Rules** alongside.
- The network rail moved into a drawer at the foot. The strip across the bottom
  says how many requests the tab has made, how many pass the current filter,
  and shows a dot when deep capture is on; clicking it opens the rail below the
  archive page. `Esc` closes the request detail, then the drawer.
- The rail is deliberately one click away rather than buried. It is where you
  find out *why* something was not saved — what type it arrived as, what MIME
  the server claimed, whether it came from the cache — which is how every
  archiving bug so far has been diagnosed. **Open the rail** at the foot of
  Rules goes straight there.
- **Reset seen** moved from the old archive toolbar to the bottom of Rules,
  beside it.
- The toolbar lost its **Arch** button: archiving is switched on in the page
  itself, which is always in front of you now. **Rec**, **Clear**, **Follow**,
  **Deep** and **Export** went into the drawer with the rail they belong to.

### Fixes

- The panel kept its own copy of the archive settings and only redrew the
  toolbar button when the worker changed them, so the on/off switch inside the
  view could disagree with what was stored. It now follows the stored value —
  and redraws only when the enabled flag actually changes, so the echo of its
  own write cannot throw away a half-typed rule name.

## 0.3.1

Higher ceilings on an HLS join: **20,000 segments** (about 22 hours of a
four-second-segment video) and **4 GB**, up from 4000 and 512 MB.

The numbers could be raised because what they guard against changed. Segments
were accumulated as an array of `Uint8Array`, so the whole video had to fit in
the offscreen document's heap before the file could be written. Each segment is
now turned into a `Blob` as it arrives, which hands it to Chrome's blob store —
backed by disk for anything large — and lets the decoded bytes be collected. A
long video no longer has to be held in memory all at once.

The segment ceiling is still checked before the first segment is requested, so
refusing an over-long playlist costs one fetch.

## 0.3.0

### HLS video, archived as one file

A site serving video over HLS gave the archiver nothing to save: the `.m3u8`
playlist is text, and the segments carrying the picture are four-second pieces
that no player opens. Both were being handled as if they were files.

A playlist is now the unit of work. Matching one means fetching it, following a
master to its highest-resolution variant, fetching every segment and writing
them as a single file — `.ts` for MPEG-TS, `.mp4` for fMP4 with its init
segment in front. AES-128 segments are decrypted on the way through.

- A playlist is matched as the video it stands for, so a *Video* rule catches
  it despite `application/vnd.apple.mpegurl` naming neither.
- The output is named for what was written: `9566.m3u8` becomes `9566.mp4`.
- Segments the page pulls for itself are skipped, said once per stream rather
  than once per segment.
- Progress is logged at quarters, so a long join does not look like a hang.
- Refused rather than botched: `SAMPLE-AES`, a playlist with a missing segment,
  and anything past 4000 segments or 512 MB.

### Fixes

- The decryption key was fetched once per segment instead of once per playlist.
  Six segment workers run at once and all of them missed the cache before the
  first fetch returned; what is cached is now the promise, not the key. Found
  by the new join suite, not by reading the code.

### Tests and tooling

Two suites join the five: `hls.test.mjs` for the playlist parser, and
`join.test.mjs`, which drives the offscreen document's HLS handler against a
faked network — segment ordering under concurrency, the init segment, real
AES-128 round trips, and the refusals. A corrupt video file is a worse outcome
than a refusal, so that is the part worth testing hardest.

## 0.2.1

Nothing was saved on a site that delivers its images as blob URLs. Three
separate causes, found by walking one request through the archiver.

- **A rule's types now consider the response, not only the request.** A page
  that fetches an image by XHR and hands the bytes to `URL.createObjectURL`
  makes a request of kind `fetch` carrying `Content-Type: image/jpeg`. An
  *Images* rule asked for kind `img` and rejected it. Either answer satisfies
  the rule now, so existing rules start working without being edited.
- **A response served from the cache is no longer judged empty.** `transferSize`
  is 0 when nothing crossed the wire, and `??` treats 0 as a value, so any rule
  with a size floor rejected every cached file. The declared length is used
  when nothing was transferred.
- **A re-signed CDN URL keeps its filename.** `Expires`, `Signature`,
  `Key-Pair-Id`, `X-Amz-*` and friends were folded into the name, so the same
  picture arrived again under a new name on every visit. Signing and
  cache-busting parameters are dropped; a query that names a variant, like
  `?w=200`, still separates the files.

A `blob:` row is also no longer dropped in silence. Its bytes cannot be
fetched — a blob URL belongs to the agent that created it — but it carries a
real MIME and looks exactly like something a rule should have saved, so it is
now logged as skipped, saying the file comes from the request that supplied it.

## 0.2.0

Everything below landed as one stretch of work on top of 0.1.0 and was never
released separately, so it is one entry rather than four invented ones.

**Reload required.** `manifest.json` gained the `downloads`, `downloads.open`
and `offscreen` permissions. Previews also need **Allow access to file URLs**,
which you turn on by hand in `chrome://extensions` → Details.

### Archiving

- Rules that save matching responses under your Downloads folder, with presets
  for images ≥ 200px, audio, and video ≥ 200px.
- Two-phase matching: type, URL, MIME and declared size are decided from
  metadata; pixel dimensions and duration wait for the real bytes.
- An offscreen document fetches, measures and holds the bytes, because an MV3
  service worker can make neither a blob URL nor a DOM.
- Filenames are scrubbed for Windows and for `..`, with a query-string digest
  so variants of one path do not collide.

### Getting past a refusal

- When a server refuses the re-request — a `Referer` check, usually — and deep
  capture is on for the tab, the archiver salvages the file from the bytes
  Chrome already handed the page, and marks it `via deep`.
- Failed entries are retried on the next load, so turning deep capture on and
  reloading picks up what the first pass missed.
- Bodies over 24 MB are refused with a reason; they cross two message
  boundaries as base64.

### The Saved tab

- A record of every file written, in `chrome.storage.local`, so it survives the
  worker being evicted and the browser restarting. *Activity* covers only the
  current session and now says so.
- A gallery of thumbnails — 72 px JPEGs of the bytes actually written, made in
  the offscreen document before the blob is released — grouped by host.
- Click a tile for that file: a preview read back off disk (images shown, video
  and audio with controls), the measurements, the rule, the source URL, and
  Open / Folder / Copy URL / Forget.
- Filter by name, host or rule; Copy list as TSV; Clear list keeps the files.

### Per-host manifests

- `archivist-manifest.json` in each host's folder, listing every file with its
  source URL, rule, type, size, dimensions or duration, and when it landed.
- Written automatically 15 seconds after a host goes quiet, and at least every
  90 seconds while files keep arriving; flushed when the panel closes or
  archiving is switched off. Turn it off with *Keep a manifest in each folder*.
- **manifest** on a host heading writes one on demand.
- A download Chrome reported as interrupted is listed but not counted, so the
  header describes what should actually be in the folder.

### Streamed video and audio

- *Save video and audio when they start*: a `<video>` keeps its request open
  until playback reaches the end, so waiting for completion meant saving a
  video only if you watched all of it. This acts on the response headers and
  fetches the file itself. Off by default — it downloads the file even if you
  stop after a second.
- Size rules on a range response are judged on the whole file from
  `Content-Range`, not on the first chunk the player asked for.

### Fixes

- Timing bars rendered full width: `.track`/`.fill` were inline spans.
- Rows never showed the HTTP method, so a GET 422 and a POST 422 looked alike.
- The search field painted light-on-dark because `color-scheme` was undeclared.
- The summary label did not flip from "declared" to "transferred" when deep
  capture was switched on.
- A folder of `../..` survived scrubbing as `_.._`, which `chrome.downloads`
  can still reject.
- The service worker failed to register: a refactor deleted a function that
  `initArchive` still called.
- The Saved toolbar stayed on screen in the item view, because an author
  `display: flex` overrides the browser's rule for `[hidden]`.

### Tests and tooling

`node dev/serve.js` serves the real panel files against a faked `chrome` API,
so the panel can be opened and measured as an ordinary page.

`node test/run.mjs` runs all five suites. Two exist because of bugs that
shipped: `parse.mjs` (`node --check` parses a `.js` file as a classic script,
so module syntax can slip past it) and `boot.test.mjs` (nothing ever loaded the
worker, so a missing function only showed up as a failed registration).

## 0.1.0

The rail: a narrow side panel listing every connection a page makes, filtered
by type, with a detail view for each request.

- `webRequest` collector, always on, metadata only, invisible to the page.
- `chrome.debugger` collector, opt-in per tab, for response bodies, real
  transfer sizes and full timing; the shallow collector stands down for any tab
  it has attached.
- Filter box with `status:`, `method:`, `domain:`, `mime:`, `type:`, `scheme:`
  and `-negation`, combined with AND.
- Detail view: General, Request, Response, Body and Timing. Copy as URL or
  cURL, export the whole log as JSON.
