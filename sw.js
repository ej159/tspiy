// sw.js — app-shell cache only. Map tiles, Overpass responses and OSRM
// road-time matrices are deliberately NOT cached here (cross-origin and/or
// already cached by js/matrix.js under its own localStorage keys).
// Bump CACHE when the shell changes so clients pick up updates.

const CACHE = 'tspiy-v47';

const SHELL = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/map.js',
  './js/geo.js',
  './js/route.js',
  './js/matrix.js',
  './js/geometry.js',
  './js/overpass.js',
  './js/oncrawl.js',
  './js/store.js',
  './js/journey.js',
  './js/ranking.js',
  './js/rankinggraph.js',
  './js/confetti.js',
  './js/tourfile.js',
  './js/placematch.js',
  './js/placeratings.js',
  './js/abbr.js', // v0.9.0 item 1: deterministic pub abbreviation codes
  './manifest.json',
  './icon.svg',
  './icon-180.png', // v0.9.1: iOS apple-touch-icon (iOS ignores SVG touch icons)
  './icon-192.png', // v0.10.1: Firefox-on-Android install icon (needs >=192px PNG)
  './icon-512.png', // v0.10.1: standard install icon for Chrome/Android splash
];

// v0.4.12: ONE flaky fetch must never block an update forever — the old
// Promise.all(SHELL.map(add)) meant a single failed shell entry rejected the
// whole install, so skipWaiting never ran and the stale shell was served on
// every reload. Retry each entry once; if it still fails, log and proceed —
// the fetch handler's cache-on-miss self-heals the entry on first use.
function addWithRetry(cache, url) {
  return cache.add(new Request(url, { cache: 'reload' }))
    .catch(() => cache.add(new Request(url, { cache: 'reload' })))
    .catch((err) => console.error('sw: shell entry failed twice —', url, err));
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      // cache:'reload' so an updated shell is never served from stale HTTP cache
      Promise.all(SHELL.map((u) => addWithRetry(c, u)))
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