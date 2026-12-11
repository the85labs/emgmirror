// The doctor's workspace (ANN-85): measurements, notes and bookmarked views, saved per upload with
// `GET` / `PUT /api/jobs/{job}/workspace` (owner only; deleted with the upload). The note text is the doctor's own:
// it is sent only to that endpoint, never to analytics or logs.
import type { Vec3 } from '../lib/coords'
import type { ToolKind } from './measure'

export type ToolView = 'slices' | 'model' | 'volume'

export interface Measurement {
  id: string
  kind: ToolKind
  view: ToolView
  /** LPS mm; for an angle the vertex is the middle point */
  points: Vec3[]
  /** slice orientation it was placed on (NiiVue axCorSag: 0 axial, 1 coronal, 2 sagittal); slices only */
  plane?: 0 | 1 | 2
  label?: string
}

export interface Annotation {
  id: string
  lps: Vec3
  text: string
}

/** Everything needed to bring a view back. Optional parts are restored when present. */
export interface ViewState {
  tab: ToolView
  sliceMode?: string
  /** slice crosshair (the slice positions), LPS mm */
  crosshair?: Vec3 | null
  window?: { centre: number; width: number; preset: string }
  /** ids of the visible structures */
  visible?: string[]
  camera?: { position: Vec3; target: Vec3; up: Vec3 }
  volume?: { azimuth: number; elevation: number; scale: number; preset?: string }
}

export interface Bookmark {
  id: string
  name: string
  state: ViewState
}

export interface Workspace {
  version: 1
  measurements: Measurement[]
  annotations: Annotation[]
  bookmarks: Bookmark[]
}

export const LIMITS = { measurements: 200, annotations: 200, bookmarks: 50, text: 280, name: 80 }

export const emptyWorkspace = (): Workspace => ({ version: 1, measurements: [], annotations: [], bookmarks: [] })

export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

const finite3 = (p: unknown): p is Vec3 => Array.isArray(p) && p.length === 3 && p.every((v) => typeof v === 'number' && Number.isFinite(v))

/** Keep only well-formed entries (the server validates too); never throws. */
export function sanitise(doc: unknown): Workspace {
  const out = emptyWorkspace()
  if (!doc || typeof doc !== 'object') return out
  const d = doc as Record<string, unknown>
  for (const m of Array.isArray(d.measurements) ? d.measurements : []) {
    if (!m || typeof m !== 'object') continue
    const x = m as Measurement
    const n = x.kind === 'distance' ? 2 : x.kind === 'angle' ? 3 : 0
    if (!n || !['slices', 'model', 'volume'].includes(x.view) || !Array.isArray(x.points) || x.points.length !== n || !x.points.every(finite3)) continue
    out.measurements.push({ id: String(x.id), kind: x.kind, view: x.view, points: x.points, ...(x.plane === 0 || x.plane === 1 || x.plane === 2 ? { plane: x.plane } : {}), label: typeof x.label === 'string' ? x.label : '' })
  }
  for (const a of Array.isArray(d.annotations) ? d.annotations : []) {
    const x = a as Annotation
    if (x && finite3(x.lps) && typeof x.text === 'string' && x.text.trim()) out.annotations.push({ id: String(x.id), lps: x.lps, text: x.text })
  }
  for (const b of Array.isArray(d.bookmarks) ? d.bookmarks : []) {
    const x = b as Bookmark
    if (x && typeof x.name === 'string' && x.name.trim() && x.state && typeof x.state === 'object') out.bookmarks.push({ id: String(x.id), name: x.name, state: x.state })
  }
  return out
}

/** The stored workspace; null when this server keeps none for the job (no such route or job): this tab only then. */
export async function loadWorkspace(job: string): Promise<Workspace | null> {
  const r = await fetch(`/api/jobs/${job}/workspace`, { cache: 'no-store' })
  if (r.status === 404 || r.status === 405 || r.status === 409) return null
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return sanitise(await r.json())
}

export async function saveWorkspace(job: string, ws: Workspace): Promise<string> {
  const r = await fetch(`/api/jobs/${job}/workspace`, {
    method: 'PUT',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ws),
  })
  if (!r.ok) {
    const j = await r.json().catch(() => ({}))
    throw new Error(j.detail || `HTTP ${r.status}`)
  }
  return ((await r.json()) as { saved_at?: string }).saved_at ?? new Date().toISOString()
}
