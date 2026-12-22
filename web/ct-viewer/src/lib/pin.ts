// "Pin for OR": keep a case on this device so it opens with the network down (DW-2, ANN-83).
//
// STABLE API (the OR-mode story, DW-5, builds on it; change only additively):
//
//   pinCase(job, opts?)  → Promise<void>          cache every file the case needs, then record the pin
//   unpinCase(job)       → Promise<void>          remove the pin and its cached files
//   isPinned(job)        → Promise<boolean>
//   listPinned()         → Promise<string[]>      pinned job ids, newest first (the DW-5 stub's contract)
//   listPinnedDetails()  → Promise<PinnedCase[]>  the same, with time, size and stage (additive)
//
// `job` is a job id (24 hex characters) or any object with a `job` field. All four work offline except pinCase,
// which downloads. They never throw for "no Cache Storage" (non-secure origins): isPinned/listPinned answer
// false/[] and pinCase rejects with a plain message.
//
// What is cached: the viewer shell (index.html and every built asset, `asset-list.json`), the case's
// `manifest.json` (or `preview.json` while it is still processing), and each file the viewer opens for it -
// the 3D model (`combined_web.glb`), the progressive volume (`ct_small`, `ct_render`), the slice volume
// (`ct_preview` or `ct`), the colour overlay (`labels_preview` or `labels`), `analysis.json`, an X-ray's
// `xray.png` - under the exact, content-versioned URLs the viewer requests (`?v=<hash>`, `fetchCache.ts`).
// The service worker (`public/sw.js`) answers those requests from the pin cache when the network is down.
//
// Privacy and access (ANN-30):
// * Caches are per signed-in user: `ctv-pin-<cache_key>` and `ctv-prefetch-<cache_key>`, where `cache_key` comes
//   from `GET /api/config` (a one-way hash of the owner id). When the signed-in user changes, `syncOwner()`
//   deletes every other user's caches, the recent-case list and (via `POST /api/session/clear-cache`,
//   `Clear-Site-Data: "cache"`) the browser's HTTP cache, so nothing of one user is ever served to another.
// * Deleting a case (`forgetCase`, called by `jobs.forgetJob` after `DELETE /api/jobs/{job}`) removes its pin and
//   every cached copy of its files. If the server answers 404 for a pinned case's manifest while online (deleted
//   elsewhere, or by the retention schedule), the service worker drops that case's cached files too.
// * Offline, the last signed-in user's pins stay readable on this device: pinning is a deliberate choice for a
//   device the user controls (OR workstation, own tablet). It is not for shared kiosks.

import { join, type Manifest, type Preview } from './manifest'
import { builtAssets } from './offline'
import { versioned, type FileVersions } from './fetchCache'

export interface PinnedCase {
  job: string
  /** result folder address, e.g. `/results/<job>/` */
  base: string
  /** ISO time the pin was made */
  pinnedAt: string
  /** number of case files cached (not counting the viewer shell) */
  files: number
  /** bytes of the case files as delivered */
  bytes: number
  /** 'complete' (manifest.json) or 'preview' (case still processing when pinned) */
  stage: 'complete' | 'preview'
}

export type JobRef = string | { job: string }

export interface PinOptions {
  /** called after each file: (done, total) */
  onProgress?: (done: number, total: number) => void
}

const OWNER_LS = 'ctv-cache-owner'
const RECENT_LS = 'ctv-recent-cases'
const INDEX_URL = '/__ctv/pins.json'
export const SHELL_CACHE = 'ctv-shell-v2'
const META_CACHE = 'ctv-meta'
const OWNER_URL = '/__ctv/owner'

const jobId = (j: JobRef): string => {
  const id = typeof j === 'string' ? j : j?.job
  if (!id || !/^[0-9a-f]{24}$/.test(id)) throw new Error('Not a case id.')
  return id
}
const hasCaches = () => typeof caches !== 'undefined'
export const pinCacheName = (key: string) => `ctv-pin-${key}`
export const prefetchCacheName = (key: string) => `ctv-prefetch-${key}`
export const caseBase = (job: string) => `/results/${job}/`

// ------------------------------------------------------------------ owner (per-user cache key)
let ownerPromise: Promise<string | null> | null = null

function lastOwner(): string | null {
  try {
    return localStorage.getItem(OWNER_LS)
  } catch {
    return null
  }
}

/**
 * Learn who is signed in (`cache_key` from `/api/config`) and, if that differs from the user this browser last
 * saw, delete everything cached for the previous user. Tells the service worker which user's caches to answer
 * from. Offline, the last known user stays current. Returns the key, or null when unknown (no server, signed out).
 */
export function syncOwner(): Promise<string | null> {
  if (!ownerPromise) ownerPromise = doSyncOwner()
  return ownerPromise
}

async function doSyncOwner(): Promise<string | null> {
  let key: string | null = null
  let known = false
  try {
    const r = await fetch('/api/config', { cache: 'no-store' })
    if (r.ok) {
      key = ((await r.json()) as { cache_key?: string | null }).cache_key ?? null
      known = true
    }
  } catch {
    /* offline: keep the last user */
  }
  const prev = lastOwner()
  if (!known) return prev
  if (prev !== key) {
    await purgeAllExcept(key)
    try {
      if (prev) await fetch('/api/session/clear-cache', { method: 'POST', cache: 'no-store' })
    } catch {
      /* best effort */
    }
    try {
      localStorage.removeItem(RECENT_LS)
      if (key) localStorage.setItem(OWNER_LS, key)
      else localStorage.removeItem(OWNER_LS)
    } catch {
      /* storage unavailable */
    }
  }
  await tellServiceWorker(key)
  return key
}

/** The current user's cache key without asking the server again (null before `syncOwner` or when unknown). */
async function ownerKey(): Promise<string | null> {
  return (await syncOwner()) ?? lastOwner()
}

async function tellServiceWorker(key: string | null): Promise<void> {
  if (!hasCaches()) return
  try {
    const meta = await caches.open(META_CACHE)
    if (key) await meta.put(OWNER_URL, new Response(key, { headers: { 'content-type': 'text/plain' } }))
    else await meta.delete(OWNER_URL)
  } catch {
    /* Cache Storage unavailable */
  }
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'owner', key })
  } catch {
    /* no service worker */
  }
}

async function purgeAllExcept(key: string | null): Promise<void> {
  if (!hasCaches()) return
  try {
    for (const name of await caches.keys()) {
      const user = /^ctv-(pin|prefetch)-(.+)$/.exec(name)
      if ((user && user[2] !== key) || name === 'ctv-offline-v1') await caches.delete(name)
    }
  } catch {
    /* Cache Storage unavailable */
  }
}

// ------------------------------------------------------------------ pin index
async function readIndex(cache: Cache): Promise<PinnedCase[]> {
  try {
    const r = await cache.match(INDEX_URL)
    const v = r ? ((await r.json()) as unknown) : []
    return Array.isArray(v) ? (v as PinnedCase[]) : []
  } catch {
    return []
  }
}

async function writeIndex(cache: Cache, list: PinnedCase[]): Promise<void> {
  await cache.put(INDEX_URL, new Response(JSON.stringify(list), { headers: { 'content-type': 'application/json' } }))
}

// ------------------------------------------------------------------ what a case needs
/** Every result-file URL the viewer requests for this case, as it requests them (content-versioned). */
export function caseFileUrls(base: string, doc: Manifest | Preview, stage: 'complete' | 'preview'): string[] {
  const fv: FileVersions = doc.file_versions
  const v = (doc.volumes ?? {}) as Record<string, string | undefined>
  const files = new Set<string>()
  const add = (f: string | undefined | null) => f && files.add(f)
  add(v.ct_small)
  add(v.ct_render)
  add(v.ct_preview ?? v.ct)
  if (stage === 'complete') {
    const m = doc as Manifest
    if (m.kind === 'xray_2d') add(m.image ?? 'xray.png')
    add(m.combined?.first)
    add(m.combined?.web)
    if (m.kind !== 'volume_only' && m.kind !== 'xray_2d') add(v.labels_preview ?? v.labels ?? 'labels.nii.gz')
    add(m.analysis?.file)
  }
  return [...files].map((f) => versioned(base, f, fv))
}

async function fetchDoc(base: string): Promise<{ url: string; doc: Manifest | Preview; stage: 'complete' | 'preview' }> {
  for (const [name, stage] of [['manifest.json', 'complete'], ['preview.json', 'preview']] as const) {
    const url = join(base, name)
    const r = await fetch(url, { cache: 'no-cache' })
    if (r.ok) return { url, doc: (await r.json()) as Manifest | Preview, stage }
    if (r.status !== 404) throw new Error(`Could not read the case (HTTP ${r.status}).`)
  }
  throw new Error('This case has nothing to show yet.')
}

// ------------------------------------------------------------------ API
/**
 * Pin a case for offline use: downloads and caches every file it needs plus the viewer shell, then records the
 * pin. Resolves once everything is stored; rejects (and leaves no partial pin recorded) if any file fails.
 * Pinning again refreshes the files (e.g. after the full model replaced a preview).
 */
export async function pinCase(job: JobRef, opts: PinOptions = {}): Promise<void> {
  const id = jobId(job)
  if (!hasCaches()) throw new Error('This browser cannot keep cases offline here (a secure connection is needed).')
  const key = await ownerKey()
  if (!key) throw new Error('Sign in to pin a case.')
  const base = caseBase(id)
  const { url: docUrl, doc, stage } = await fetchDoc(base)
  const caseUrls = [docUrl, ...caseFileUrls(base, doc, stage)]
  const shellUrls = [...new Set([new URL('/', location.href).href, new URL('/index.html', location.href).href, ...(await builtAssets())])]
  const total = caseUrls.length + shellUrls.length
  let done = 0
  const pins = await caches.open(pinCacheName(key))
  const shell = await caches.open(SHELL_CACHE)
  let bytes = 0
  for (const u of caseUrls) {
    const r = await fetch(u, { cache: u === docUrl ? 'no-cache' : 'default' })
    if (!r.ok) throw new Error(`Could not download ${new URL(u, location.href).pathname.split('/').pop()} (HTTP ${r.status}).`)
    const body = await r.arrayBuffer()
    bytes += body.byteLength
    const headers = new Headers(r.headers)
    headers.delete('content-encoding') // the body is stored decoded
    headers.delete('content-length')
    await pins.put(u, new Response(body, { status: 200, headers }))
    opts.onProgress?.(++done, total)
  }
  for (const u of shellUrls) {
    if (!(await shell.match(u))) {
      const r = await fetch(u)
      if (r.ok) await shell.put(u, r)
    }
    opts.onProgress?.(++done, total)
  }
  const list = (await readIndex(pins)).filter((p) => p.job !== id)
  list.unshift({ job: id, base, pinnedAt: new Date().toISOString(), files: caseUrls.length, bytes, stage })
  await writeIndex(pins, list)
}

/** Remove a pin and every cached file of that case (this user). */
export async function unpinCase(job: JobRef): Promise<void> {
  const id = jobId(job)
  if (!hasCaches()) return
  const key = await ownerKey()
  if (!key) return
  const pins = await caches.open(pinCacheName(key))
  await deleteCaseEntries(pins, id)
  await writeIndex(pins, (await readIndex(pins)).filter((p) => p.job !== id))
}

export async function isPinned(job: JobRef): Promise<boolean> {
  const id = jobId(job)
  return (await listPinned()).includes(id)
}

/** Pinned job ids of the signed-in user on this device, newest first. */
export async function listPinned(): Promise<string[]> {
  return (await listPinnedDetails()).map((p) => p.job)
}

export async function listPinnedDetails(): Promise<PinnedCase[]> {
  if (!hasCaches()) return []
  const key = lastOwner() ?? (await ownerKey())
  if (!key) return []
  try {
    if (!(await caches.has(pinCacheName(key)))) return []
    return await readIndex(await caches.open(pinCacheName(key)))
  } catch {
    return []
  }
}

async function deleteCaseEntries(cache: Cache, job: string): Promise<number> {
  let n = 0
  for (const req of await cache.keys()) {
    const p = new URL(req.url).pathname
    if (p.startsWith(`/results/${job}/`) || p.startsWith(`/api/jobs/${job}`)) if (await cache.delete(req)) n++
  }
  return n
}

/**
 * After a delete (ANN-30 AC 9): remove the case from every pin index, the recent-case list, and every user's
 * caches on this device. `jobs.forgetJob` calls this; it works without Cache Storage.
 */
export async function forgetCase(job: string): Promise<void> {
  forgetRecent(job)
  if (!hasCaches()) return
  try {
    for (const name of await caches.keys()) {
      if (!name.startsWith('ctv-pin-')) continue
      const c = await caches.open(name)
      await deleteCaseEntries(c, job)
      await writeIndex(c, (await readIndex(c)).filter((p) => p.job !== job))
    }
  } catch {
    /* Cache Storage unavailable */
  }
}

// ------------------------------------------------------------------ recent cases (prefetch source)
/** Remember that this case was opened (newest first, at most 10; job ids only, per user, this device). */
export function rememberRecent(job: string): void {
  try {
    const list = recentCases().filter((j) => j !== job)
    list.unshift(job)
    localStorage.setItem(RECENT_LS, JSON.stringify(list.slice(0, 10)))
  } catch {
    /* storage unavailable */
  }
}

export function recentCases(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_LS) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((j): j is string => typeof j === 'string' && /^[0-9a-f]{24}$/.test(j)) : []
  } catch {
    return []
  }
}

function forgetRecent(job: string): void {
  try {
    localStorage.setItem(RECENT_LS, JSON.stringify(recentCases().filter((j) => j !== job)))
  } catch {
    /* storage unavailable */
  }
}
