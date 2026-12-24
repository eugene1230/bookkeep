/* Bookkeep Mobile Service Worker — offline cache-first app shell.
 * - Never activates itself during install; waits for the page to post 'SKIP_WAITING'
 *   after the user confirms the update (and no unsaved entry draft exists).
 * - Never caches or intercepts cross-origin requests (Frankfurter / GitHub APIs).
 * - CACHE_NAME and PRECACHE_ASSETS are stamped by `python -B release.py` (content hash of every
 *   deployable asset); `release.py --check` fails when they are stale. Do not edit them by hand.
 * Not precached on purpose: sw.js itself (served no-cache), _headers, .nojekyll and release.py.
 * All paths are relative so the app works at a GitHub Pages subpath (https://<user>.github.io/<repo>/).
 */
const CACHE_NAME = "bk-mobile-205425fd";
const CACHE_PREFIX = 'bk-mobile-';

const PRECACHE_ASSETS = [
  './',
  './css/app.css',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './index.html',
  './js/charts.js',
  './js/crypto_backup.js',
  './js/domain.js',
  './js/investment_engine.js',
  './js/ledger_engine.js',
  './js/main.js',
  './js/portable.js',
  './js/recurring_engine.js',
  './js/reports_engine.js',
  './js/store.js',
  './js/themes.js',
  './js/ui_accounts.js',
  './js/ui_analysis.js',
  './js/ui_entry.js',
  './js/ui_history.js',
  './js/ui_home.js',
  './js/ui_recurring.js',
  './js/ui_settings.js',
  './manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(PRECACHE_ASSETS.map((url) => new Request(url, { cache: 'reload' })))),
  );
  // Intentionally no automatic activation here (see the 'message' handler).
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'SKIP_WAITING' || (data && data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
  } else if (data === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'VERSION', version: CACHE_NAME });
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // External APIs (api.frankfurter.dev, api.github.com, …) always go straight to the network.
  if (url.origin !== self.location.origin) return;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match('./index.html') || await cache.match('./');
      if (cached) return cached;
      try {
        return await fetch(req);
      } catch {
        return new Response('<!doctype html><meta charset="utf-8"><title>離線</title><p style="font-family:sans-serif;padding:24px">目前離線，且尚未完成快取。請連線後重新開啟。</p>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  if (url.pathname.endsWith('/sw.js')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});
