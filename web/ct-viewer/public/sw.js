// Service worker of the viewer (DW-2, ANN-83): app shell offline, "Pin for OR" cases offline, per-user caches.
// Hand-written (no build plugin, no dependency to pin). The page-side API is src/lib/pin.ts.
//
// Caches
//   ctv-shell-v2        index.html and the built assets (no user data)
//   ctv-pin-<key>       pinned cases of the user whose cache key is <key> (from GET /api/config, via the page)
//   ctv-meta            /__ctv/owner: the current user's cache key, so this worker knows whose pins to answer from
//
// Requests (same origin, GET only; everything else goes straight to the network)
//   navigation          network first; offline: the cached shell (the viewer is one page with ?result=...)
//   /api/...            network only (job status, config, ...: never cached here)
//   /results/<job>/x.json   network first (the manifest changes as a job advances, and a deleted job must 404);
//                       a 404 from the server drops every cached file of that job; offline: the current user's pin
//   /results/<job>/x?v=<hash>  the current user's pin first (content-addressed: it cannot be stale), else network
//   /results/<job>/x    network first, offline: the pin
//   anything else       the shell cache first (hashed asset names), else network (and kept in the shell cache)
//
// Only the current user's pin cache is ever read. The page purges other users' caches when the signed-in user
// changes and removes a deleted job's files (postMessage {type: 'forget', job} as a second path).
const SHELL = 'ctv-shell-v2'
const META = 'ctv-meta'
const OWNER_URL = '/__ctv/owner'
let owner = null
let ownerLoaded = null

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      // the v1 offline cache held result files under no user key: never serve it again
      for (const name of await caches.keys()) if (name === 'ctv-offline-v1') await caches.delete(name)
      await self.clients.claim()
    })(),
  ),
)

async function currentOwner() {
  if (owner !== null) return owner
  if (!ownerLoaded)
    ownerLoaded = (async () => {
      try {
        const r = await (await caches.open(META)).match(OWNER_URL)
        owner = r ? await r.text() : ''
      } catch {
        owner = ''
      }
      return owner
    })()
  return ownerLoaded
}

async function pinCache() {
  const key = await currentOwner()
  return key ? caches.open(`ctv-pin-${key}`) : null
}

async function fromPin(req) {
  const c = await pinCache()
  return c ? c.match(req, { ignoreVary: true }) : undefined
}

async function forgetJob(job) {
  for (const name of await caches.keys()) {
    if (!name.startsWith('ctv-pin-')) continue
    const cache = await caches.open(name)
    for (const req of await cache.keys()) {
      const p = new URL(req.url).pathname
      if (p.startsWith(`/results/${job}/`) || p.startsWith(`/api/jobs/${job}`)) await cache.delete(req)
    }
    const idx = await cache.match('/__ctv/pins.json')
    if (idx) {
      const list = (await idx.json()).filter((p) => p.job !== job)
      await cache.put('/__ctv/pins.json', new Response(JSON.stringify(list), { headers: { 'content-type': 'application/json' } }))
    }
  }
}

self.addEventListener('message', (e) => {
  const msg = e.data || {}
  if (msg.type === 'owner') {
    owner = typeof msg.key === 'string' ? msg.key : ''
    ownerLoaded = Promise.resolve(owner)
    return
  }
  // ANN-30: a deleted upload leaves no copy here (the page also clears Cache Storage itself)
  if (msg.type === 'forget' && /^[0-9a-f]{24}$/.test(msg.job || '')) e.waitUntil(forgetJob(msg.job))
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__ctv/')) return

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((r) => {
          if (r.ok && (url.pathname === '/' || url.pathname.endsWith('/index.html')))
            caches.open(SHELL).then((c) => c.put(new URL('/', self.location.href).href, r.clone()))
          return r
        })
        .catch(async () => {
          const c = await caches.open(SHELL)
          return (await c.match(new URL('/', self.location.href).href)) || (await c.match(new URL('/index.html', self.location.href).href)) || Response.error()
        }),
    )
    return
  }

  const result = /^\/results\/([0-9a-f]{24})\//.exec(url.pathname)
  if (result) {
    const job = result[1]
    if (url.pathname.endsWith('.json')) {
      e.respondWith(
        fetch(req)
          .then((r) => {
            if (r.status === 404) e.waitUntil(forgetJob(job)) // deleted on the server: nothing of it stays here
            return r
          })
          .catch(async () => (await fromPin(req)) || Response.error()),
      )
      return
    }
    if (url.searchParams.has('v')) {
      e.respondWith(fromPin(req).then((hit) => hit || fetch(req)))
      return
    }
    e.respondWith(fetch(req).catch(async () => (await fromPin(req)) || Response.error()))
    return
  }

  e.respondWith(
    caches.open(SHELL).then(async (c) => {
      const hit = await c.match(req, { ignoreVary: true })
      if (hit) return hit
      const r = await fetch(req)
      if (r.ok && url.pathname.includes('/assets/')) c.put(req, r.clone())
      return r
    }),
  )
})
