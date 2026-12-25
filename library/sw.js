// Keeps the app shell available offline. The library data itself is cached by the app.
const CACHE = 'library-v91';
const SHELL = ['./', 'index.html', 'demo.js', 'app.js', 'style.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PICS).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Cover pictures never change (each has its own file name): kept on the phone once loaded, so they show instantly next time.
const PICS = 'library-pics';
async function picture(req) {
  const c = await caches.open(PICS);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const res = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
  if (res.ok) {
    c.put(req.url, res.clone());
    // Keep the newest ~800 pictures.
    c.keys().then((ks) => ks.length > 800 && Promise.all(ks.slice(0, ks.length - 800).map((k) => c.delete(k))));
  }
  return res;
}

// Network first (so updates arrive right away), cache as fallback when offline.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'GET' && url.pathname.includes('/storage/v1/object/public/covers/')) {
    e.respondWith(picture(e.request).catch(() => fetch(e.request)));
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    // no-cache: always ask GitHub Pages whether the file changed (cheap), instead of using the browser's 10-minute copy.
    fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' })
      .then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
  );
});
