const CACHE_NAME = 'f11-carlog-v27';
const APP_SHELL = [
  './',
  './index.html',
  './probe.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/splash-f11.jpg',
  './css/app.css',
  './js/config.js',
  './js/calc.js',
  './js/charts.js',
  './js/reports.js',
  './js/seed.js',
  './js/storage.js',
  './js/api.js',
  './js/obd.js',
  './js/vendor/jsqr.js',
  './js/qr-codec.js',
  './js/qr-scanner.js',
  './js/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Skip cross-origin requests (e.g., Google Apps Script API, fonts, etc.)
  if (url.origin !== self.location.origin) return;

  // Navigation requests fall back to cached index.html when offline
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(req)
          .then((resp) => {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
            return resp;
          })
          .catch(() => caches.match('./index.html'));
      })
    );
    return;
  }

  // Cache-First for App Shell static assets
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return resp;
      });
    })
  );
});
