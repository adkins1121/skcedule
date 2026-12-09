// skedule service worker. It caches only the app shell (pages' static files).
// Schedules, feeds and API responses are never cached: they always come from the network.
const CACHE = 'skedule-shell-v1';
const SHELL = ['/offline.html', '/styles.css', '/fonts/alfa-slab-one.woff2', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/feed/')) return; // private: network only
  if (url.pathname.startsWith('/media/')) return; // video needs the browser's own Range requests: network only

  if (req.mode === 'navigate') {
    // Pages always load fresh; offline shows an explanation instead of a stale schedule.
    event.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    event.respondWith(fetch(req).catch(() => caches.match(req)));
  }
});
