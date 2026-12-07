/* Achieved — service worker
 *
 * Updates: BUILD changes on every published commit (stamped automatically by
 * .githooks/pre-commit). A changed BUILD makes this file byte-different, so
 * the browser installs the new worker, which takes over immediately; an open
 * page reloads once, at an idle moment (see "App updates" in app.js).
 *
 * Caching:
 *  - App code (HTML, JS, CSS, manifest): network first, revalidated past the
 *    HTTP cache, so a launch online always gets the latest published files.
 *    Offline (or on a very slow network) the cached copy is used.
 *  - Icons: cache first (they rarely change; a new BUILD refreshes them).
 *
 * Your data is NOT stored here. It lives in localStorage, which updates and
 * cache clean-up never touch.
 */
const BUILD = '20261207-201340';
const CACHE_PREFIX = 'achieved-';
const CACHE_VERSION = CACHE_PREFIX + BUILD;
const NETWORK_TIMEOUT_MS = 4000;

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './config.js',
  './discoveries.json',
  './manifest.json',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_VERSION);
    // cache: 'reload' skips the browser's HTTP cache (GitHub Pages sends
    // max-age=600), so a new version never precaches files from the old one.
    await cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' })));
    // Take over at once (older versions of the page can't ask us to). An open
    // page reloads to the new version only when it's idle (see app.js).
    await self.skipWaiting();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
  if (event.data && event.data.type === 'get-build' && event.ports[0]) event.ports[0].postMessage(BUILD);
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Remove only Achieved's own older caches.
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const isAppCode = (req, url) =>
  req.mode === 'navigate' || /\.(?:html|js|css|json|webmanifest)$/.test(url.pathname) || url.pathname.endsWith('/');

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/service-worker.js')) return; // never serve the worker from cache

  // All page navigations resolve to the single app page.
  const cacheKey = req.mode === 'navigate' ? './index.html' : req;
  event.respondWith(isAppCode(req, url) ? networkFirst(req, cacheKey, event) : cacheFirst(req, cacheKey));
});

async function networkFirst(req, cacheKey, event) {
  const cache = await caches.open(CACHE_VERSION);
  // 'no-cache' revalidates with the server (cheap: 304 when unchanged).
  const fresh = fetch(req.mode === 'navigate' ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' })
                                              : new Request(req, { cache: 'no-cache' }))
    .then((res) => {
      if (res && res.ok && res.type === 'basic') {
        const copy = res.clone();
        event.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
      }
      return res;
    });
  const cached = await cache.match(cacheKey, { ignoreSearch: true });
  if (!cached) return fresh.catch(() => offline());
  // Prefer the network; fall back to the cached copy if offline or too slow.
  let timer;
  const slow = new Promise((resolve) => { timer = setTimeout(() => resolve(cached), NETWORK_TIMEOUT_MS); });
  try {
    const res = await Promise.race([fresh.catch(() => cached), slow]);
    return res && res.ok ? res : cached;
  } finally {
    clearTimeout(timer);
  }
}

async function cacheFirst(req, cacheKey) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(cacheKey, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && res.ok && res.type === 'basic') cache.put(cacheKey, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    return offline();
  }
}

const offline = () => new Response('Offline', { status: 503, statusText: 'Offline' });

// ---------------------------------------------------------------------------
// Daily reminders (Web Push from the Achieved push server)
// Every push shows a notification; nothing is ever marked complete here.
// ---------------------------------------------------------------------------

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) { data = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Achieved', {
    body: data.body || 'Your commitment starts now.',
    tag: data.tag || undefined,
    icon: './icons/icon-192.png',
    badge: './icons/favicon-32.png',
    data: { url: data.url || './' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || './', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.registration.scope)) {
        await client.focus();
        client.postMessage({ type: 'open', url: target });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
