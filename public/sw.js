// Mastiska Service Worker — caches the shell for fast loads, and shows
// push notifications for reminders even when the app isn't open.
const CACHE = 'mastiska-v23';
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

// A reminder came in from the server, even though no tab is open.
self.addEventListener('push', e => {
  let data = { title: 'Reminder', body: 'You have a reminder.' };
  try { if (e.data) data = { ...data, ...e.data.json() }; } catch (err) {}
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag || 'mastiska-reminder',
      icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 192 192'><rect width='192' height='192' rx='40' fill='%23000000'/><text y='132' x='37' font-size='104' font-family='system-ui,sans-serif' font-weight='800' fill='%23ff8a3d'>M</text></svg>",
      data: { url: data.url || '/' }
    })
  );
});

// Tapping the notification should bring an existing tab to the front
// rather than always opening a new one.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const c of clients) { if ('focus' in c) return c.focus(); }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});