// sw.js — app-shell cache only. Map tiles, Overpass responses and OSRM
// road-time matrices are deliberately NOT cached here (cross-origin and/or
// already cached by js/matrix.js under its own localStorage keys).
// Bump CACHE when the shell changes so clients pick up updates.

const CACHE = 'tspiy-v23';

const SHELL = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/map.js',
  './js/geo.js',
  './js/route.js',
  './js/matrix.js',
  './js/overpass.js',
  './js/oncrawl.js',
  './js/store.js',
  './manifest.json',
  './icon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      // cache:'reload' so an updated shell is never served from stale HTTP cache
      Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' }))))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(
      (hit) =>
        hit ||
        fetch(e.request)
          .then((res) => {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
            return res;
          })
          .catch(() => caches.match('./index.html'))
    )
  );
});