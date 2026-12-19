// Network-first cache so the installed PC app works offline and always takes the newest version when online.
const C = 'myfuji-v1'
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(C).then(c => c.addAll(['./', './index.html', './manifest.webmanifest', './icon.svg']))) })
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return
  const response = fetch(e.request)
  e.waitUntil(response.then(r => {
    if (!r.ok || r.status === 206) return
    const copy = r.clone()
    return caches.open(C).then(cache => cache.put(e.request, copy))
  }).catch(() => {}))
  e.respondWith(response.catch(async () => {
    const cache = await caches.open(C)
    const hit = await cache.match(e.request)
    if (hit) return hit
    if (e.request.mode === 'navigate') {
      const page = await cache.match('./index.html')
      if (page) return page
    }
    return Response.error()
  }))
})
