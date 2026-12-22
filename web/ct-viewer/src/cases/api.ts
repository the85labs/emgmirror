// The case library's server calls (ANN-82): `GET /api/cases`, `PATCH /api/cases/{job}`, and the last-view link.

/** The viewer modes a case reopens in: the 3D viewer's tabs and the X-ray viewer's modes. */
export const LAST_VIEWS = ['model', 'volume', 'slices', 'xray:body', 'xray:side', 'xray:xray'] as const
export type LastView = (typeof LAST_VIEWS)[number]

export interface Case {
  job: string
  created: string | null
  updated: string | null
  modality: 'CT' | 'MR' | 'XR' | null
  kind: 'mesh' | 'volume_only' | 'xray_2d' | string | null
  region: string | null
  region_source: 'confirmed' | 'file' | 'detected' | null
  regions: string[]
  state: 'uploading' | 'queued' | 'running' | 'done' | 'failed' | string | null
  step: string | null
  progress: number
  preview_ready: boolean
  error_class: string | null
  label: string | null
  last_view: LastView | null
  thumbnail: string | null
  /** second-opinion sharing (a later story); always false for now */
  shared: boolean
}

/**
 * The signed-in user's cases, newest first; `null` when there is no case library to show: not signed in, or a
 * static copy of the viewer with no server behind it (the home page is then the upload page, as before).
 */
export async function loadCases(signal?: AbortSignal): Promise<Case[] | null> {
  try {
    const r = await fetch('/api/cases', { cache: 'no-store', signal, headers: { Accept: 'application/json' } })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return null
    const body = await r.json()
    return Array.isArray(body?.cases) ? (body.cases as Case[]) : null
  } catch {
    return null
  }
}

export async function updateCase(job: string, patch: { label?: string | null; last_view?: LastView }): Promise<Case> {
  const r = await fetch(`/api/cases/${job}`, {
    method: 'PATCH',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const body = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(body.detail || `Could not save (HTTP ${r.status}).`)
  return body as Case
}

/** The address that opens a case in the viewer, in the mode it was last shown in. */
export function caseUrl(c: Pick<Case, 'job' | 'last_view'>): string {
  const q = new URLSearchParams({ result: `/results/${c.job}/`, job: c.job })
  if (c.last_view) q.set('view', c.last_view)
  return `/?${q}`
}

/** `?view=` of the current address, when it names a known mode. */
export function requestedView(): LastView | null {
  const v = new URLSearchParams(location.search).get('view')
  return (LAST_VIEWS as readonly string[]).includes(v ?? '') ? (v as LastView) : null
}

let pending: { job: string; view: LastView; timer: number } | null = null

/**
 * The user switched views: keep it in the address (a reload reopens it) and tell the server (shortly, so quick
 * switching sends one request). Failures are silent: the last view is a convenience.
 */
export function rememberView(job: string, view: LastView): void {
  try {
    const u = new URL(location.href)
    u.searchParams.set('view', view)
    history.replaceState(history.state, '', u)
  } catch {
    /* no history API */
  }
  if (pending) clearTimeout(pending.timer)
  const timer = window.setTimeout(flushView, 400)
  pending = { job, view, timer }
}

/** Send a pending last view now (also when the page is left: the request outlives the page). */
export function flushView(): void {
  if (!pending) return
  const { job, view, timer } = pending
  pending = null
  clearTimeout(timer)
  try {
    void fetch(`/api/cases/${job}`, {
      method: 'PATCH',
      keepalive: true,
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ last_view: view }),
    }).catch(() => undefined)
  } catch {
    /* offline */
  }
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', flushView)
