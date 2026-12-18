// Mastiska Service Worker — caches the shell for fast loads
const CACHE = 'mastiska-v12';
const SHELL = ['/', '/manifest.json'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Always fetch API calls fresh — never cache them
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(fetch(e.request));
    return;
  }
  // The HTML document itself (the app shell): network-first. A UI
  // update should be visible on the very next load, not whenever the
  // browser next gets around to noticing sw.js changed — that lag is
  // what caused "why am I seeing the old UI" repeatedly. Cache is only
  // a fallback for offline use.
  if (e.request.mode === 'navigate' || url.pathname === '/') {
    e.respondWith(
      fetch(e.request).then(res => {
        if (res.ok) caches.open(CACHE).then(c => c.put(e.request, res.clone()));
        return res;
      }).catch(() => caches.open(CACHE).then(c => c.match(e.request)))
    );
    return;
  }
  // Everything else (icons, manifest, fonts): cache-first, then
  // revalidate in the background — these rarely change and benefit
  // from instant loads.
  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(e.request);
      const fetchPromise = fetch(e.request).then(res => {
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});