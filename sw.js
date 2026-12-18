const CACHE_PREFIX = 'inertia-pwa-';
const CACHE = `${CACHE_PREFIX}v8`;
const BASE = self.registration.scope;
const CORE_ASSETS = [
  './',
  'index.html',
  'styles.css',
  'app.mjs',
  'feeds.mjs',
  'inertia-engine.mjs',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
].map(path => new URL(path, BASE).href);

const MEDIA_ASSETS = [
  ...Array.from({ length: 18 }, (_, i) => `assets/amz-${i + 1}.webp`),
  ...Array.from({ length: 16 }, (_, i) => `assets/wiki-${i + 1}.jpg`),
  'assets/photo-1.jpg',
  'assets/photo-2.jpg',
].map(path => new URL(path, BASE).href);

const ALL_ASSETS = [...CORE_ASSETS, ...MEDIA_ASSETS];
const SHELL = new URL('index.html', BASE).href;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ALL_ASSETS.map(url => new Request(url, { cache: "reload" })))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE)
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!url.href.startsWith(BASE)) return;
  url.search = '';
  const isShell = url.href === BASE || url.href === SHELL;
  if (!ALL_ASSETS.includes(url.href)) return;

  const cacheKey = isShell ? SHELL : url.href;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const networkResponse = await fetch(request, { cache: "no-cache" });
      if (networkResponse && networkResponse.ok) {
        cache.put(cacheKey, networkResponse.clone());
      }
      return networkResponse;
    } catch {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      throw new Error('Offline and not cached');
    }
  })());
});
