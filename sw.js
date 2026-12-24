/* HanziCraft Safe Service Worker v2.1 (GitHub Pages /Trv/)
 * - TIDAK pernah menyimpan cache Firebase, Google Auth, Google Drive, Translate, atau Gemini API.
 * - Network-First untuk HTML / JS / JSON agar pembaruan kode & sinkronisasi selalu mutakhir.
 */
'use strict';

const CACHE_NAME = 'hanzicraft-shell-v2.1';
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './firebase-sync.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png'
];

const BYPASS_HOSTS = [
  'firestore.googleapis.com',
  'firebase.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'firebaselogging.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'accounts.google.com',
  'apis.google.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
  'www.gstatic.com',
  'translate.googleapis.com',
  'api.mymemory.translated.net',
  'generativelanguage.googleapis.com'
];

function shouldBypass(url) {
  if (url.origin !== self.location.origin) return true;
  if (url.pathname.endsWith('/sw.js')) return true;
  if (BYPASS_HOSTS.some(function (h) { return url.hostname.indexOf(h) !== -1; })) return true;
  if (url.search && url.search.indexOf('nocache=') !== -1) return true;
  return false;
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.allSettled(
        PRECACHE_URLS.map(function (assetUrl) {
          return fetch(new Request(assetUrl, { cache: 'reload' }))
            .then(function (res) {
              if (res && res.ok) return cache.put(assetUrl, res);
            })
            .catch(function () {});
        })
      );
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          if (key.indexOf('hanzicraft-') === 0 && key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', function (event) {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data.type === 'CLEAR_CACHE') {
    event.waitUntil(
      caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) { return caches.delete(k); }));
      })
    );
  }
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (shouldBypass(url)) return;

  const isDocOrCode =
    req.mode === 'navigate' ||
    req.destination === 'document' ||
    req.destination === 'script' ||
    /\.(html|js|mjs|json|css)$/i.test(url.pathname) ||
    url.pathname.endsWith('/');

  if (isDocOrCode) {
    // Network-First: ambil versi terbaru dulu; jika offline pakai cache
    event.respondWith(
      fetch(req)
        .then(function (res) {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put(req, copy).catch(function () {});
            });
          }
          return res;
        })
        .catch(function () {
          return caches.match(req).then(function (cached) {
            if (cached) return cached;
            if (req.mode === 'navigate') return caches.match('./index.html') || caches.match('./');
            return new Response('Offline', { status: 503, statusText: 'Offline' });
          });
        })
    );
    return;
  }

  // Stale-While-Revalidate untuk ikon & aset statis lokal
  event.respondWith(
    caches.match(req).then(function (cached) {
      const fetchPromise = fetch(req).then(function (res) {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(req, copy).catch(function () {});
          });
        }
        return res;
      }).catch(function () { return cached; });
      return cached || fetchPromise;
    })
  );
});
