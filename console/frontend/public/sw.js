const cachePrefix = 'shiloh-jarvis-shell-'
const cacheName = cachePrefix + 'v1'
const appShell = new URL('./', self.location.href)

async function fetchShell() {
  // The shell is static HTML. Fetch a clean copy independent of the browser session.
  const response = await fetch(appShell, {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error'
  })
  if (response.ok && response.headers.get('content-type')?.startsWith('text/html')) {
    try {
      const cache = await caches.open(cacheName)
      await cache.put(appShell, response.clone())
    } catch {
      // A failed cache write never prevents the online shell from loading.
    }
  }
  return response
}

self.addEventListener('install', (event) => {
  event.waitUntil(fetchShell().catch(() => {}))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(cachePrefix) && key !== cacheName)
            .map((key) => caches.delete(key))
        )
      )
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET' || request.mode !== 'navigate') return
  if (request.headers.get('accept')?.toLowerCase().includes('text/event-stream')) return
  const url = new URL(request.url)
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return
  // Only a query-free shell navigation can receive the cached HTML.
  if (url.origin !== appShell.origin || url.pathname !== appShell.pathname || url.search) return

  event.respondWith(
    fetchShell().catch(async () => {
      const cached = await caches.match(appShell, { cacheName })
      return cached ?? Response.error()
    })
  )
})
