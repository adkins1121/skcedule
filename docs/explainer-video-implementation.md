# Explainer video implementation guide

This directory adds the 1-minute beginner explainer video and supporting assets for `skcedule`. The instructions below match the current Railway Node server (`server.js`), static bundler (`scripts/embed-assets.mjs`), service worker (`public/sw.js`), and SPA views (`public/views.js`).

## Included assets

All media files live in top-level `media/` outside `public/`:

| File | Purpose | Specs |
| --- | --- | --- |
| `media/skcedule-explainer.mp4` | Main explainer video with narration, background music, and burned-in captions | 64s, 1920x1080 (16:9), 30 fps, H.264 High (`yuv420p`, `faststart`), AAC-LC 48 kHz stereo, ~9.2 MB |
| `media/skcedule-explainer-poster.jpg` | Clean brand hero frame shown before playback starts | 1920x1080 JPEG, ~156 KB |
| `media/skcedule-explainer.vtt` | WebVTT captions for HTML5 `<track kind="captions">` | Synced to MP4 narration |
| `media/skcedule-explainer.srt` | SRT captions for social uploads, YouTube, or future edits | Synced to MP4 narration |

## Keep `media/` outside `public/`

Do not move these files into `public/`. `scripts/embed-assets.mjs` packs every file in `public/` as base64 inside `src/assets.gen.js` and throws on unsupported extensions. Base64-encoding a 9.2 MB MP4 would inflate `src/assets.gen.js` to roughly 12.5 MB, decode it into memory on every cold start, exceed Cloudflare Worker bundle limits, and break iOS Safari playback because `src/static.js` does not serve HTTP byte ranges.

## Changes to implement

### 1. Copy `media/` in `Dockerfile`

Add `COPY media ./media` next to `COPY public ./public` so the Railway container includes `/app/media`:

```dockerfile
COPY public ./public
COPY media ./media
```

### 2. Stream `/media/*` with byte-range support in `server.js`

Handle `GET` and `HEAD` requests to `/media/<filename>` in `server.js` before delegating to `handleRequest(...)`.

Requirements:

- Validate paths strictly against `/^\/media\/([a-z0-9._-]+)$/i` and resolve inside `join(process.cwd(), 'media')` so path traversal returns `404`.
- Serve only known extensions:
  - `.mp4`: `video/mp4`
  - `.jpg`: `image/jpeg`
  - `.vtt`: `text/vtt; charset=utf-8`
  - `.srt`: `text/plain; charset=utf-8`
- Include `Accept-Ranges: bytes`, `Cache-Control: public, max-age=604800`, `X-Content-Type-Options: nosniff`, and an `ETag` based on file size and mtime.
- Support HTTP `Range` requests (`bytes=start-end` and `bytes=start-`). Return `206 Partial Content` with `Content-Range: bytes ${start}-${end}/${size}` and `Content-Length: ${end - start + 1}`, streaming the requested byte slice via `fs.createReadStream(filePath, { start, end })`.
- Return `416 Range Not Satisfiable` with `Content-Range: bytes */${size}` for invalid or out-of-bounds ranges.
- On `HEAD`, send the same headers and status (`200` or `206`) with an empty body.
- Support `If-None-Match` (`304 Not Modified`) on non-range requests.

Byte-range (`206`) streaming is required for iOS Safari `<video>` playback and timeline scrubbing.

### 3. Bypass `/media/` in `public/sw.js`

In the `fetch` listener of `public/sw.js`, return early for `/media/` alongside `/api/` and `/feed/`:

```js
if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/feed/') || url.pathname.startsWith('/media/')) return;
```

Do not add the MP4 to the `SHELL` cache array. Letting the browser handle media requests directly avoids service worker conflicts with `206 Partial Content` responses on Safari.

### 4. Embed the video on the home page in `public/views.js`

Place the video inside the existing `"How it works"` panel in `viewHome()` (above the `<ol class="plain">` step list, or in its own `"Watch how it works"` panel immediately above `"How it works"`):

```html
<div class="explainer">
  <video
    controls
    playsinline
    preload="metadata"
    poster="/media/skcedule-explainer-poster.jpg"
    aria-label="One-minute overview of how skcedule works">
    <source src="/media/skcedule-explainer.mp4" type="video/mp4">
    <track kind="captions" src="/media/skcedule-explainer.vtt" srclang="en" label="English">
    <p>Your browser cannot play this video. <a href="/media/skcedule-explainer.mp4">Download the explainer video (MP4)</a>.</p>
  </video>
</div>
```

Keep `<track kind="captions">` without the `default` attribute. The MP4 already has burned-in visual captions, so omitting `default` prevents duplicate captions on screen while keeping the track available to screen readers, closed-caption toggles, and `scripts/a11y.mjs` (`axe-core` `video-caption`).

Optional: add a collapsible `<details class="panel quiet"><summary>Watch the 1-minute overview</summary>...</details>` in `viewGuide()` so people who open a shared `/c/<key>` link directly can also watch the video.

### 5. Style the player in `public/styles.css`

Match the existing collegiate navy, gold, and cream tokens without causing layout shift:

```css
.explainer {
  border-radius: calc(var(--radius) - 4px);
  overflow: hidden;
  border: 1px solid var(--line);
  background: var(--navy-950);
}

.explainer video {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: var(--navy-950);
}
```

Ensure `video:focus-visible` remains clearly visible under the existing `:focus-visible` rule.

### 6. Cloudflare Worker alternative (`wrangler.jsonc`)

Production currently runs on Railway (`server.js`), so the steps above cover the live deployment. If the optional Cloudflare Worker deployment is enabled later, serve `media/` from Cloudflare R2 or a Wrangler static assets directory rather than `scripts/embed-assets.mjs`.

## Verification

1. Run `npm run build` and confirm `src/assets.gen.js` succeeds and contains no files from `media/`.
2. Add tests covering `/media/skcedule-explainer.mp4` (`200` full GET, `206` byte-range request with `Content-Range`, `HEAD`, `416` invalid range, `404` unknown file, and `404` on `../` traversal), then run `npm test`.
3. Start the server locally and verify with `curl -I` and `curl -r 0-1023 -i http://127.0.0.1:8080/media/skcedule-explainer.mp4` that `Accept-Ranges: bytes` and `206 Partial Content` are returned.
4. Run `scripts/a11y.mjs` against `/` and verify zero `axe-core` violations.
5. Check playback, poster rendering, and seeking on desktop and mobile Safari (`playsinline` prevents forced fullscreen on iPhone).
