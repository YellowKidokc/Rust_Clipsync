// App-shell cache so the phone app opens offline. Relay API calls (/v1/*) are never cached.
const CACHE = 'clipsync-shell-v1'
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './index.html']))) })
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))))
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/v1/') || url.pathname === '/health') return
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone(); void caches.open(CACHE).then((c) => c.put(e.request, copy)); return res
  }).catch(() => caches.match(e.request).then((r) => r ?? caches.match('./index.html'))))
})
