// Prefetch of recent cases (DW-2, ANN-83): once the home screen (or a case) has loaded, fetch the manifest and the
// small progressive volume (`ct_small`) of the 3 most recent other cases at low priority, so opening one of them
// shows a 3D volume from the browser cache.
//
// Recent cases come from `GET /api/cases` (the case library, DW-1) when `/api/config` says `case_library: true`, otherwise from the
// cases this browser opened (`pin.recentCases`, per signed-in user). Files land in the browser's HTTP cache: the
// small volume under its content-versioned URL (`immutable`), the manifest as a revalidatable copy. Nothing is
// prefetched on a metered/slow connection (`navigator.connection.saveData` or 2G) or while offline.

import { join, type Manifest, type Preview } from './manifest'
import { versioned } from './fetchCache'
import { forgetCase, recentCases, syncOwner } from './pin'

const LOW = { priority: 'low' } as RequestInit

interface CaseRow {
  job?: string
  id?: string
}

async function libraryCases(): Promise<string[] | null> {
  // only servers that announce the case library (DW-1: `case_library: true` in /api/config) are asked, so older
  // servers see no 404s
  try {
    const cfg = await fetch('/api/config', { cache: 'no-store', ...LOW })
    if (!cfg.ok || !((await cfg.json()) as { case_library?: boolean }).case_library) return null
  } catch {
    return null
  }
  try {
    const r = await fetch('/api/cases', { cache: 'no-store', ...LOW })
    if (!r.ok) return null
    const body = (await r.json()) as unknown
    const rows = (Array.isArray(body) ? body : (body as { cases?: unknown[] })?.cases) as CaseRow[] | undefined
    if (!Array.isArray(rows)) return null
    return rows.map((c) => c?.job ?? c?.id).filter((j): j is string => typeof j === 'string' && /^[0-9a-f]{24}$/.test(j))
  } catch {
    return null
  }
}

function constrained(): boolean {
  const c = (navigator as unknown as { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return !navigator.onLine || !!c?.saveData || /(^|-)2g$/.test(c?.effectiveType ?? '')
}

/** Prefetch up to `n` recent cases other than `except`. Returns the job ids it prefetched. Never throws. */
export async function prefetchRecent(n = 3, except: string | null = null): Promise<string[]> {
  if (constrained()) return []
  await syncOwner()
  const jobs = ((await libraryCases()) ?? recentCases()).filter((j) => j !== except).slice(0, n)
  const done: string[] = []
  for (const job of jobs) {
    const base = `/results/${job}/`
    try {
      let doc: Manifest | Preview | null = null
      for (const name of ['manifest.json', 'preview.json']) {
        const r = await fetch(join(base, name), LOW)
        if (r.ok) {
          doc = (await r.json()) as Manifest | Preview
          break
        }
        if (r.status !== 404) break
      }
      if (!doc) {
        await forgetCase(job) // deleted (or not ours any more): forget it here too
        continue
      }
      const small = doc.volumes?.ct_small
      if (small) await fetch(versioned(base, small, doc.file_versions), LOW).then((r) => r.arrayBuffer())
      done.push(job)
    } catch {
      /* offline or refused: try the next one */
    }
  }
  ;(window as unknown as { __ctvPrefetched?: string[] }).__ctvPrefetched = done
  return done
}

/** Run `prefetchRecent` when the browser is idle (or after 1.5 s). */
export function prefetchWhenIdle(except: string | null = null): void {
  const run = () => void prefetchRecent(3, except)
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback
  if (ric) ric(run, { timeout: 3000 })
  else setTimeout(run, 1500)
}
