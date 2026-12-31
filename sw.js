/* Bookkeep Mobile Service Worker — offline cache-first app shell.
 * - Never activates itself during install; waits for the page to post 'SKIP_WAITING'
 *   after the user confirms the update (and no unsaved entry draft exists).
 * - Never caches or intercepts cross-origin requests (Frankfurter / GitHub APIs).
 * - CACHE_NAME and PRECACHE_ASSETS are stamped by `python -B release.py` (content hash of every
 *   deployable asset); `release.py --check` fails when they are stale. Do not edit them by hand.
 * Not precached on purpose: sw.js itself (served no-cache), _headers, .nojekyll and release.py.
 * All paths are relative so the app works at a GitHub Pages subpath (https://<user>.github.io/<repo>/).
 */
const CACHE_NAME = "bk-mobile-f4d47ad8";
const CACHE_PREFIX = 'bk-mobile-';
let openCachePromise = null;

function getCache() {
  if (!openCachePromise) {
    openCachePromise = caches.open(CACHE_NAME).catch((err) => {
      openCachePromise = null;
      throw err;
    });
  }
  return openCachePromise;
}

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

async function cleanResponse(res) {
  if (!res || !res.redirected) return res;
  const body = await res.arrayBuffer();
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
}

async function fetchClean(absUrl) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(new Request(absUrl, { cache: 'reload' }));
      if (res && res.ok) return await cleanResponse(res);
      lastErr = new Error(`HTTP ${res ? res.status : 'unknown'} for ${absUrl}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to precache ${absUrl}`);
}

function precacheUrls() {
  return PRECACHE_ASSETS.map(rel => new URL(rel, self.registration.scope).href);
}

async function forEachPrecacheUrl(urls, visit) {
  let next = 0;
  async function worker() {
    while (next < urls.length) await visit(urls[next++]);
  }
  await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
}

async function precacheAll(cache) {
  await forEachPrecacheUrl(precacheUrls(), async url => cache.put(url, await fetchClean(url)));
}

async function getCacheStatus(cache) {
  const urls = precacheUrls();
  const hits = await Promise.all(urls.map(url => cache.match(url)));
  const missing = urls.filter((_, index) => !hits[index]);
  return { version: CACHE_NAME, cachedCount: urls.length - missing.length,
    expectedCount: PRECACHE_ASSETS.length, complete: missing.length === 0, missing };
}

const pendingCacheWrites = new Map();

async function putIfMissing(cache, url, response) {
  const pending = pendingCacheWrites.get(url);
  if (pending) {
    await pending;
    return false;
  }
  const write = (async () => {
    if (await cache.match(url)) return false;
    await cache.put(url, await response());
    return true;
  })();
  pendingCacheWrites.set(url, write);
  try {
    return await write;
  } finally {
    pendingCacheWrites.delete(url);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => precacheAll(cache)),
  );
  // Intentionally no automatic activation here (see the 'message' handler).
});

self.addEventListener('activate', (event) => {
  openCachePromise = null;
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const type = typeof event.data === 'string' ? event.data : event.data?.type;
  const reply = (payload) => {
    if (event.ports && event.ports[0]) event.ports[0].postMessage(payload);
    else if (event.source) event.source.postMessage(payload);
  };
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'GET_VERSION') {
    reply({ type: 'VERSION', version: CACHE_NAME, expectedCount: PRECACHE_ASSETS.length });
  } else if (type === 'CACHE_STATUS') {
    event.waitUntil((async () => {
      const { missing, ...status } = await getCacheStatus(await getCache());
      reply({ type: 'CACHE_STATUS', ...status, missingCount: missing.length });
    })());
  } else if (type === 'PRECACHE_NOW') {
    event.waitUntil((async () => {
      try {
        const cache = await getCache();
        const { missing } = await getCacheStatus(cache);
        let repairedCount = 0;
        await forEachPrecacheUrl(missing, async url => {
          if (await putIfMissing(cache, url, () => fetchClean(url))) repairedCount++;
        });
        const { version, cachedCount, expectedCount, complete } = await getCacheStatus(cache);
        reply({ type: 'PRECACHE_RESULT', ok: true, version, cachedCount, expectedCount, repairedCount, complete });
      } catch (err) {
        reply({ type: 'PRECACHE_RESULT', ok: false, version: CACHE_NAME, expectedCount: PRECACHE_ASSETS.length, error: String(err?.message || err) });
      }
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // External APIs (api.frankfurter.dev, api.github.com, …) always go straight to the network.
  if (url.origin !== self.location.origin) return;
  const scope = self.registration.scope;
  const scopePath = new URL(scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const indexUrl = new URL('index.html', scope).href;
      const cache = await getCache();
      const cached = await cache.match(indexUrl, { ignoreSearch: true })
        || await cache.match(scope, { ignoreSearch: true })
        || await cache.match(req, { ignoreSearch: true });
      if (cached) return await cleanResponse(cached);
      try {
        const res = await fetch(req);
        if (res && res.ok && res.type === 'basic') {
          const clean = await cleanResponse(res.clone());
          if (url.pathname === scopePath || url.pathname === scopePath + 'index.html') {
            await putIfMissing(cache, indexUrl, () => clean.clone()).catch(() => {});
          }
          return clean;
        }
        return res;
      } catch {
        return new Response('<!doctype html><meta charset="utf-8"><title>離線</title><p style="font-family:sans-serif;padding:24px">目前離線，且尚未完成快取。請連線後重新開啟。</p>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  if (url.pathname.endsWith('/sw.js')) return;

  event.respondWith((async () => {
    const cache = await getCache();
    const bareUrl = url.origin + url.pathname;
    const cached = await cache.match(req, { ignoreSearch: true })
      || await cache.match(bareUrl);
    if (cached) return await cleanResponse(cached);
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') {
        const clean = await cleanResponse(res.clone());
        await putIfMissing(cache, bareUrl, () => clean.clone()).catch(() => {});
        return clean;
      }
      return res;
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});
