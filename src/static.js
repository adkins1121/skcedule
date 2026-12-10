// Serves the web app's static files from the copy packed into the Worker
// (src/assets.gen.js). Has the same `fetch(request)` shape as a static-assets binding.
import { FILES } from './assets.gen.js';

const decoded = new Map();
function bytes(path) {
  let body = decoded.get(path);
  if (!body) {
    const bin = atob(FILES[path].b64);
    body = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i);
    decoded.set(path, body);
  }
  return body;
}

function cacheControl(path) {
  // Fonts and icons rarely change; everything else must revalidate so a new deploy shows up at once.
  return path.startsWith('/fonts/') || path.startsWith('/icons/') ? 'public, max-age=604800' : 'no-cache';
}

export const embeddedAssets = {
  async fetch(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    let path = new URL(request.url).pathname;
    if (path === '/') path = '/index.html';
    // Plain pages such as /privacy and /terms are served from their .html files.
    if (!Object.hasOwn(FILES, path) && Object.hasOwn(FILES, `${path.replace(/\/$/, '')}.html`)) path = `${path.replace(/\/$/, '')}.html`;
    if (!Object.hasOwn(FILES, path)) {
      // Unknown paths without a file extension are app routes: serve the app shell.
      if (/\.[a-z0-9]+$/i.test(path)) return new Response('Not found', { status: 404 });
      path = '/index.html';
    }
    const file = FILES[path];
    const headers = {
      'content-type': file.type,
      etag: file.etag,
      'cache-control': cacheControl(path),
      'x-content-type-options': 'nosniff',
    };
    if (request.headers.get('if-none-match') === file.etag) return new Response(null, { status: 304, headers });
    return new Response(request.method === 'HEAD' ? null : bytes(path), { headers });
  },
};
