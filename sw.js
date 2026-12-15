// One small cache for the app itself: the page, the manifest, the icons and the
// offline page. No API answer and no photo is ever kept here.
// Change this name when the app changes, so the old cache is dropped.
const CACHE = 'mcc-app-v1';

const APP_FILES = [
  '/',
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png'
];

// Only these paths may be cached. Everything else (the API, the photos) goes
// straight to the network.
function isAppFile(pathname) {
  if (APP_FILES.includes(pathname)) return true;
  if (pathname === '/index.html') return true;
  return pathname.startsWith('/icons/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // The API is never cached, and its no-store rule stays in force.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;

  // A page visit reads the network first, so a new version always arrives.
  // The cached copy is used only when the line is down.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) {
          const cache = await caches.open(CACHE);
          await cache.put('/', fresh.clone());
        }
        return fresh;
      } catch (err) {
        const cache = await caches.open(CACHE);
        // The page itself is cached, so it opens offline. Any other address
        // has no copy, and then the small offline page is shown.
        if (url.pathname === '/' || url.pathname === '/index.html') {
          const page = await cache.match('/');
          if (page) return page;
        }
        const offline = await cache.match('/offline.html');
        if (offline) return offline;
        throw err;
      }
    })());
    return;
  }

  if (!isAppFile(url.pathname)) return;

  // The app files: network first, then the cached copy.
  event.respondWith((async () => {
    try {
      const fresh = await fetch(request);
      if (fresh && fresh.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(request, fresh.clone());
      }
      return fresh;
    } catch (err) {
      const cached = await caches.match(request);
      if (cached) return cached;
      throw err;
    }
  })());
});
