/* ==========================================================================
   CENTRAL DE CANAIS — PWA SERVICE WORKER (sw.js)
   Enables iOS/Android/Desktop Standalone Install + Offline Encrypted Vault
   ========================================================================== */

const CACHE_NAME = 'central-canais-pwa-v2';
const SHELL_ASSETS = [
  './',
  './index.html',
  './tokens.css',
  './styles.css',
  './vault-engine.js',
  './app.js',
  './manifest.webmanifest',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png',
  './favicon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Dynamic API calls (localhost mode): always network
  if (url.pathname.includes('/api/')) return;

  // Encrypted vault.enc & HTML shell: Network-First so daily 07:00 updates arrive immediately,
  // falling back to cached copy if user opens the app offline (airplane / weak 5G).
  const isVaultOrDoc =
    url.pathname.endsWith('vault.enc') ||
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('index.html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css');

  if (isVaultOrDoc) {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res && res.ok && url.origin === self.location.origin) {
            const cleanUrl = url.pathname.endsWith('vault.enc')
              ? new Request(url.origin + url.pathname)
              : req;
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(cleanUrl, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => {
          const fallbackReq = url.pathname.endsWith('vault.enc')
            ? new Request(url.origin + url.pathname)
            : req;
          return caches.match(fallbackReq).then((m) => m || caches.match('./index.html'));
        })
    );
    return;
  }

  // Icons, fonts & CDN scripts: Cache-First with background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const netFetch = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || netFetch;
    })
  );
});
