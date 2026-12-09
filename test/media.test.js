import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveMedia, mediaFile, parseRange } from '../src/media.js';

// A stand-in video: 1000 bytes with a recognisable pattern, plus a poster and captions.
const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
let root;
let mediaDir;
let server;
let base;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'skcedule-media-'));
  mediaDir = join(root, 'media');
  mkdirSync(mediaDir);
  writeFileSync(join(mediaDir, 'clip.mp4'), VIDEO);
  writeFileSync(join(mediaDir, 'poster.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(join(mediaDir, 'clip.vtt'), 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n');
  writeFileSync(join(mediaDir, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHi\n');
  writeFileSync(join(mediaDir, 'notes.txt'), 'not a media type');
  writeFileSync(join(root, 'secret.mp4'), 'outside the media folder');
  server = createServer((req, res) => serveMedia(req, res, mediaDir));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true });
});

// Raw request so the path reaches the server exactly as written (fetch would normalise "..").
function raw(method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('MEDIA-01: GET serves the whole file with type, length, ranges and caching headers', async () => {
  const res = await raw('GET', '/media/clip.mp4');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'video/mp4');
  assert.equal(res.headers['content-length'], '1000');
  assert.equal(res.headers['accept-ranges'], 'bytes');
  assert.match(res.headers.etag, /^"[0-9a-f]+-[0-9a-f]+"$/);
  assert.match(res.headers['cache-control'], /public, max-age=\d+/);
  assert.ok(res.headers['last-modified']);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(res.body, VIDEO);

  assert.equal((await raw('GET', '/media/poster.jpg')).headers['content-type'], 'image/jpeg');
  const vtt = await raw('GET', '/media/clip.vtt');
  assert.equal(vtt.headers['content-type'], 'text/vtt; charset=utf-8');
  assert.ok(vtt.body.toString().startsWith('WEBVTT'));
  assert.equal((await raw('GET', '/media/clip.srt')).headers['content-type'], 'text/plain; charset=utf-8');
});

test('MEDIA-02: Range requests get 206 Partial Content with the exact bytes', async () => {
  const first = await raw('GET', '/media/clip.mp4', { range: 'bytes=0-1' }); // what iOS Safari asks for first
  assert.equal(first.status, 206);
  assert.equal(first.headers['content-range'], 'bytes 0-1/1000');
  assert.equal(first.headers['content-length'], '2');
  assert.equal(first.headers['accept-ranges'], 'bytes');
  assert.deepEqual(first.body, VIDEO.subarray(0, 2));

  const mid = await raw('GET', '/media/clip.mp4', { range: 'bytes=100-299' });
  assert.equal(mid.status, 206);
  assert.equal(mid.headers['content-range'], 'bytes 100-299/1000');
  assert.deepEqual(mid.body, VIDEO.subarray(100, 300));

  const open = await raw('GET', '/media/clip.mp4', { range: 'bytes=900-' });
  assert.equal(open.headers['content-range'], 'bytes 900-999/1000');
  assert.deepEqual(open.body, VIDEO.subarray(900));

  const suffix = await raw('GET', '/media/clip.mp4', { range: 'bytes=-10' });
  assert.equal(suffix.headers['content-range'], 'bytes 990-999/1000');
  assert.deepEqual(suffix.body, VIDEO.subarray(990));

  const past = await raw('GET', '/media/clip.mp4', { range: 'bytes=990-5000' });
  assert.equal(past.headers['content-range'], 'bytes 990-999/1000', 'an end past the file is clamped');
  assert.equal(past.body.length, 10);
});

test('MEDIA-03: HEAD returns the headers only', async () => {
  const head = await raw('HEAD', '/media/clip.mp4');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '1000');
  assert.equal(head.headers['accept-ranges'], 'bytes');
  assert.equal(head.headers['content-type'], 'video/mp4');
  assert.equal(head.body.length, 0);

  const ranged = await raw('HEAD', '/media/clip.mp4', { range: 'bytes=0-99' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-length'], '100');
  assert.equal(ranged.body.length, 0);
});

test('MEDIA-04: an unsatisfiable range gets 416 with the file size', async () => {
  for (const range of ['bytes=1000-', 'bytes=5000-6000', 'bytes=-0']) {
    const res = await raw('GET', '/media/clip.mp4', { range });
    assert.equal(res.status, 416, range);
    assert.equal(res.headers['content-range'], 'bytes */1000', range);
    assert.equal(res.body.length, 0);
  }
  // Malformed or multi-range headers are ignored and the whole file is sent.
  for (const range of ['bytes=abc', 'items=0-1', 'bytes=0-1,5-6', 'bytes=10-5']) {
    const res = await raw('GET', '/media/clip.mp4', { range });
    assert.equal(res.status, 200, range);
    assert.equal(res.body.length, 1000, range);
  }
});

test('MEDIA-05: ETag revalidation and If-Range', async () => {
  const { etag } = (await raw('HEAD', '/media/clip.mp4')).headers;
  const cached = await raw('GET', '/media/clip.mp4', { 'if-none-match': etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
  assert.equal((await raw('GET', '/media/clip.mp4', { 'if-none-match': '"other"' })).status, 200);

  const sameFile = await raw('GET', '/media/clip.mp4', { range: 'bytes=0-9', 'if-range': etag });
  assert.equal(sameFile.status, 206);
  const changed = await raw('GET', '/media/clip.mp4', { range: 'bytes=0-9', 'if-range': '"stale"' });
  assert.equal(changed.status, 200, 'a changed file is sent whole');
  assert.equal(changed.body.length, 1000);
});

test('MEDIA-06: missing files, other types and other methods are refused', async () => {
  assert.equal((await raw('GET', '/media/nope.mp4')).status, 404);
  assert.equal((await raw('GET', '/media/notes.txt')).status, 404, 'only media types are served');
  assert.equal((await raw('GET', '/media/')).status, 404);
  const post = await raw('POST', '/media/clip.mp4');
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
});

test('MEDIA-07: path traversal never leaves the media folder', async () => {
  for (const path of [
    '/media/../secret.mp4',
    '/media/..%2fsecret.mp4',
    '/media/%2e%2e%2fsecret.mp4',
    '/media/%2e%2e/secret.mp4',
    '/media/..%5csecret.mp4',
    '/media/sub/clip.mp4',
    '/media/%2fetc%2fpasswd',
    '/media/clip.mp4%00.jpg',
    '/media/.hidden.mp4',
    '/media/%E0%A4%A.mp4',
  ]) {
    const res = await raw('GET', path);
    assert.equal(res.status, 404, path);
    assert.ok(!res.body.toString().includes('outside the media folder'), path);
  }
  assert.equal(mediaFile(mediaDir, '/media/../secret.mp4'), null);
  assert.equal(mediaFile(mediaDir, '/media/clip.mp4?v=2'), join(mediaDir, 'clip.mp4'), 'a query string is ignored');
});

test('MEDIA-08: parseRange edge cases', () => {
  assert.deepEqual(parseRange('bytes=0-0', 10), { start: 0, end: 0 });
  assert.deepEqual(parseRange('bytes=-20', 10), { start: 0, end: 9 });
  assert.equal(parseRange('bytes=0-', 0), 'unsatisfiable', 'nothing to send from an empty file');
  assert.equal(parseRange('bytes=-', 10), null);
});

test('MEDIA-09: wiring — Docker image, service worker and home page', async () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  assert.match(read('Dockerfile'), /^COPY media \.\/media$/m);
  assert.match(read('public/sw.js'), /startsWith\('\/media\/'\)\) return;/);
  assert.match(read('server.js'), /serveMedia\(req, res, mediaDir\)/);
  const views = read('public/views.js');
  const video = /<video [^>]*>/.exec(views)[0];
  for (const attr of ['controls', 'playsinline', 'preload="metadata"', 'poster="/media/skcedule-explainer-poster.jpg"']) {
    assert.ok(video.includes(attr), attr);
  }
  const track = /<track [^>]*>/.exec(views)[0];
  assert.equal(track, '<track kind="captions" src="/media/skcedule-explainer.vtt" srclang="en" label="English">');
  assert.ok(!/\bdefault\b/.test(track), 'captions are offered, not forced on');
  const { FILES } = await import('../src/assets.gen.js');
  assert.ok(Object.keys(FILES).length && !Object.keys(FILES).some((k) => k.startsWith('/media/')), 'media is not packed into the app bundle');
});
