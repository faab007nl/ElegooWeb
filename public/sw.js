// Service worker: makes the dashboard installable and lets the app shell open offline.
//
// Never cached or intercepted: live data (/api/*, /ws, the MJPEG camera streams, the
// compat APIs). A stale temperature or a cached camera frame would be worse than an error.
// Cached: the app shell — the page itself (network-first, so a deploy shows up on the next
// load) and Vite's fingerprinted /assets/* (cache-first; their names change every build).
const CACHE_NAME = 'cc2-shell-v3';
const SHELL = ['/manifest.json', '/icons/icon-192.png', '/icons/icon.svg'];
const LIVE = /^\/(api|ws|share|login|logout|mcp|moonraker|octoprint|server|printer|machine|access|websocket)(\/|$|\?)/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((c) => c.addAll(SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || LIVE.test(url.pathname)) return;

  // Fingerprinted build assets: cache-first.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
    return;
  }

  // Page navigations and other static files: network-first, cached copy when offline.
  event.respondWith(
    fetch(req)
      .then((res) => {
        // `redirected` = bounced to /login: never cache the login page as the app.
        if (res.ok && !res.redirected && (req.mode === 'navigate' || SHELL.includes(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req.mode === 'navigate' ? '/' : req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req.mode === 'navigate' ? '/' : req).then((hit) => hit || Response.error())),
  );
});
