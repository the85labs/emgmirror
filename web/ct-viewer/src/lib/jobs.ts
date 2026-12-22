import { forgetCase } from './pin'
import { dropBuffers } from './fetchCache'
// Deleting an upload and the public app config (ANN-30).

/** `DELETE /api/jobs/{job}`: removes the upload and everything made from it. Returns the server's deletion time. */
export async function deleteJob(job: string): Promise<string> {
  const r = await fetch(`/api/jobs/${job}`, { method: 'DELETE', cache: 'no-store' })
  if (!r.ok) {
    const j = await r.json().catch(() => ({}))
    throw new Error(j.detail || `Delete failed (HTTP ${r.status}).`)
  }
  const body = (await r.json()) as { deleted_at?: string }
  return body.deleted_at ?? new Date().toISOString()
}

/** The job id in a result folder address such as `/results/<job>/`. */
export function jobFromBase(base: string): string | null {
  const m = /^\/results\/([0-9a-f]{24})\//.exec(base)
  return m ? m[1] : null
}

const nameKey = (job: string) => `ctv-upload-name:${job}`

/** Remember, in this browser tab only, which file an upload came from: the delete dialog names it. Never sent. */
export function rememberUploadName(job: string, name: string): void {
  try {
    sessionStorage.setItem(nameKey(job), name)
  } catch {
    /* storage unavailable: the dialog falls back to the upload's kind and time */
  }
}

export function uploadName(job: string): string | null {
  try {
    return sessionStorage.getItem(nameKey(job))
  } catch {
    return null
  }
}

/**
 * After a delete: drop every copy of the job this browser holds. Cache Storage entries (the offline service
 * worker's cache included) for `/results/<job>/` and `/api/jobs/<job>`, the "saved for offline" marker and the
 * remembered file name, the offline pin (DW-2) and in-memory downloads. The server's delete answer also carries
 * `Clear-Site-Data: "cache"`, which empties the browser's HTTP cache. Works when there is no service worker or no Cache Storage (non-secure origins).
 */
export async function forgetJob(job: string): Promise<number> {
  let removed = 0
  try {
    if (typeof caches !== 'undefined') {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name)
        for (const req of await cache.keys()) {
          const url = new URL(req.url)
          if (url.pathname.startsWith(`/results/${job}/`) || url.pathname.startsWith(`/api/jobs/${job}`) || url.search.includes(job)) {
            if (await cache.delete(req)) removed++
          }
        }
      }
    }
  } catch {
    /* Cache Storage unavailable */
  }
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'forget', job })
  } catch {
    /* no service worker */
  }
  await forgetCase(job) // DW-2: its offline pin and the recent-case list
  dropBuffers(job)
  for (const store of [localStorage, sessionStorage]) {
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i)
        if (k && k.includes(job)) store.removeItem(k)
      }
    } catch {
      /* storage unavailable */
    }
  }
  return removed
}

export interface AppConfig {
  /**
   * `CTAPP_RETENTION_DAYS`: the one retention value (the sweeper deletes jobs older than this; the ANN-77 notice
   * words it). null until the retention period is set (pending regulatory, ANN-79): the UI then makes no timing
   * promise.
   */
  retention_days: number | null
  /** Contact for withdrawal and complaints shown in the ANN-77 notice; null when not configured. */
  grievance_contact?: string | null
}

/** `GET /api/config`; null when the server is not reachable (static hosting): no retention statement then. */
export async function loadConfig(): Promise<AppConfig | null> {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' })
    if (!r.ok) return null
    return (await r.json()) as AppConfig
  } catch {
    return null
  }
}
