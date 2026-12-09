// Serves /media/* (the explainer video, its poster and captions) straight from disk on the
// Node server. These files are large, so they stay out of public/ and are never packed into
// src/assets.gen.js. Supports HEAD, ETag revalidation and single byte ranges, which iOS Safari
// needs before it will play or scrub a video.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const MEDIA_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
};

const PREFIX = '/media/';
// One flat folder of plainly named files: no subfolders, no dot-files, nothing to escape with.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CACHE_CONTROL = 'public, max-age=604800';

export function isMediaPath(url) {
  return typeof url === 'string' && url.startsWith(PREFIX);
}

// Returns the absolute path of a servable file for a request URL, or null.
export function mediaFile(mediaDir, url) {
  const raw = url.split(/[?#]/)[0].slice(PREFIX.length);
  let name;
  try { name = decodeURIComponent(raw); } catch { return null; }
  if (!SAFE_NAME.test(name) || name.includes('..')) return null;
  if (!Object.hasOwn(MEDIA_TYPES, extname(name).toLowerCase())) return null;
  const root = resolve(mediaDir);
  const path = resolve(join(root, name));
  return path.startsWith(root + sep) ? path : null;
}

// Parses a Range header against a file size. Returns { start, end } for one satisfiable range,
// 'unsatisfiable' when it can't be met, or null to ignore it and send the whole file
// (malformed, not bytes, or several ranges — RFC 9110 lets a server do that).
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null;
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

function plain(res, status, text, extra = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
  res.end(text);
}

// Handles a /media/* request on a Node http response. Always answers.
export async function serveMedia(req, res, mediaDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    plain(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    return;
  }
  const path = mediaFile(mediaDir, req.url);
  let info = null;
  if (path) {
    try { info = await stat(path); } catch { info = null; }
  }
  if (!info || !info.isFile()) {
    plain(res, 404, 'Not found');
    return;
  }

  const size = info.size;
  const etag = `"${size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    'content-type': MEDIA_TYPES[extname(path).toLowerCase()],
    'accept-ranges': 'bytes',
    etag,
    'last-modified': info.mtime.toUTCString(),
    'cache-control': CACHE_CONTROL,
    'x-content-type-options': 'nosniff',
  };

  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag || t.trim() === '*')) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  let range = null;
  const ifRange = req.headers['if-range'];
  if (req.headers.range && (!ifRange || ifRange.trim() === etag)) range = parseRange(req.headers.range, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': '0' });
    res.end();
    return;
  }

  let status = 200;
  let start = 0;
  let end = size - 1;
  if (range) {
    status = 206;
    ({ start, end } = range);
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['content-length'] = String(size === 0 ? 0 : end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(path, { start, end }), res);
  } catch (err) {
    // A viewer scrubbing or closing the page aborts the stream; that's normal, not a failure.
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('media stream failed', req.url, err);
    res.destroy();
  }
}
