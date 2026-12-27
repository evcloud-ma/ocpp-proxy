// Lets the installed app open without a connection. It only keeps the app's own files: nothing under /api is ever stored.
const CACHE = 'app-2', SHELL = '/app', LASTING = /^\/(assets|fonts)\//;

self.addEventListener('install', (e) => e.waitUntil((async () => {
  const cache = await caches.open(CACHE), page = await fetch(SHELL, { cache: 'no-cache' });
  if (!page.ok) throw new Error('The app could not be loaded');
  const files = [...(await page.clone().text()).matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
  await cache.addAll([...new Set([...files, '/fonts/ibm-plex-sans.woff2', '/fonts/ibm-plex-mono-400.woff2'])]);
  await cache.put(SHELL, page);
  await self.skipWaiting();
})()));

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

const keep = async (key, response) => {
  const cache = await caches.open(CACHE);
  await cache.put(key, response);
  // Files of older versions pile up: drop the oldest.
  const old = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith('/assets/'));
  for (const r of old.slice(0, Math.max(0, old.length - 24))) await cache.delete(r);
};

self.addEventListener('fetch', (e) => {
  const { request } = e, url = new URL(request.url), path = url.pathname;
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (request.mode === 'navigate') {
    if (path !== SHELL && !path.startsWith(SHELL + '/')) return;
    // Always the newest version when there is a connection.
    e.respondWith(fetch(request).then((r) => {
      if (r.ok) e.waitUntil(keep(SHELL, r.clone()));
      return r;
    }).catch(async () => (await caches.match(SHELL)) ?? Response.error()));
  } else if (LASTING.test(path)) {
    e.respondWith(caches.match(request).then((hit) => hit ?? fetch(request).then((r) => {
      if (r.ok) e.waitUntil(keep(request, r.clone()));
      return r;
    })));
  } else if (path === '/theme.js' || path.startsWith('/img/')) {
    e.respondWith(fetch(request).catch(async () => (await caches.match(request)) ?? Response.error()));
  }
});
