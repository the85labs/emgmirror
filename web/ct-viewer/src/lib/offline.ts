// Service-worker registration and "save this result for offline use" (static folders; uploads: pin.ts).
export async function registerSW(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return null
  try {
    return await navigator.serviceWorker.register('./sw.js', { scope: './' })
  } catch {
    return null
  }
}

/** All built files (from asset-list.json written at build time). */
export async function builtAssets(): Promise<string[]> {
  try {
    const r = await fetch(new URL('asset-list.json', location.href), { cache: 'no-store' })
    if (!r.ok) return []
    return ((await r.json()) as string[]).map((f) => new URL(f, location.href).href)
  } catch {
    return []
  }
}

/** Every same-origin file this page has loaded, plus the result's files. */
export function offlineUrls(resultFiles: string[]): string[] {
  const here = location.origin
  const loaded = performance
    .getEntriesByType('resource')
    .map((e) => e.name)
    .filter((u) => u.startsWith(here))
  const page = new URL(location.href)
  const shell = [page.pathname, page.pathname + page.search]
  const all = [...shell, ...loaded, ...resultFiles.map((f) => new URL(f, location.href).href)]
  return [...new Set(all.map((u) => new URL(u, location.href).href))]
}

/**
 * Keep a static, non-user result folder (the bundled sample or demo) and the viewer shell offline, in the shell
 * cache the service worker answers from. Uploads are pinned per user with `pin.ts` instead (DW-2).
 */
export async function saveStaticOffline(urls: string[], onProgress: (done: number, total: number) => void): Promise<void> {
  if (typeof caches === 'undefined') throw new Error('offline storage needs a secure connection')
  const cache = await caches.open('ctv-shell-v2')
  let done = 0
  const failed: string[] = []
  for (const u of urls) {
    if (/\/results\/[0-9a-f]{24}\//.test(new URL(u, location.href).pathname)) continue // user data: never here
    try {
      const r = await fetch(u, { cache: 'reload' })
      if (!r.ok) throw new Error(String(r.status))
      await cache.put(u, r)
    } catch {
      failed.push(u)
    }
    onProgress(++done, urls.length)
  }
  if (failed.length) throw new Error(`${failed.length} files failed`)
}
