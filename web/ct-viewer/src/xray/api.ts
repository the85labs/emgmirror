// Result-manifest fields and server calls for the X-ray confirm flow (ANN-67). Contract (server side, same story):
//  - manifest `kind: "xray_2d"` carries `xray.resolved` (= xray_regions.resolve(metadata)), `xray.notices`,
//    `xray.image` {file, width, height} and `xray.is_photo`;
//  - POST /api/jobs/{job}/xray/confirm {region, view, side|null, flipped} -> {job, xray_confirmed};
//    400 with `detail` for an invalid combination (side missing on a paired region, side on a midline region),
//    409 when the job is not a finished X-ray. Every confirm is also appended to `xray_confirm_history` in
//    intake.json, and the manifest's `xray.confirmed` / `intake.xray_confirm_history` are updated, so a reload opens
//    the confirmed view with its history.
import type { Manifest } from '../lib/manifest'
import type { Side, ViewCode } from './vocab'

export interface Resolved {
  region: string | null
  view: string
  side: Side | null
  confidence: 'high' | 'medium' | 'low' | 'none'
  needs_confirmation: boolean
  reasons: string[]
  candidates: string[]
  out_of_mvp: boolean
  laterality: 'required' | 'none' | null
  suggested: { region: string | null; view: string | null; side: string | null }
  source: { region: string | null; view: string | null; side: string | null }
}

export interface XrayInfo {
  resolved?: Resolved
  /** the last confirm (written by the server into the manifest) */
  confirmed?: Confirmed
  notices?: string[]
  image?: { file: string; width: number; height: number }
  is_photo?: boolean
  ImageLaterality?: string | null
  Laterality?: string | null
  PatientOrientation?: string | string[] | null
  [key: string]: unknown
}

export interface Choice {
  region: string | null
  view: ViewCode
  side: Side | null
  flipped: boolean
}

export interface Confirmed extends Choice {
  by: 'user' | 'file_confirmed'
  at: string
  /** E4: the file's laterality tags, when the chosen side was compared with them */
  file_side?: Record<string, string>
  side_differs_from_file?: boolean
}

export interface ConfirmResponse {
  job: string
  xray_confirmed: Confirmed
}

export const xrayInfo = (m: Manifest): XrayInfo => ((m as unknown as { xray?: XrayInfo }).xray ?? {}) as XrayInfo

/** Confirms stored before this page was opened (a reload after Confirm): the last one and the history, oldest first. */
export function storedConfirms(m: Manifest): { confirmed: Confirmed | null; history: Confirmed[] } {
  const confirmed = xrayInfo(m).confirmed ?? null
  const raw = (m as unknown as { intake?: { xray_confirm_history?: unknown } }).intake?.xray_confirm_history
  const history = Array.isArray(raw) ? (raw as Confirmed[]) : confirmed ? [confirmed] : []
  // the server only stores confirms with a body area from the vocabulary
  return confirmed?.region ? { confirmed, history } : { confirmed: null, history: [] }
}

/** Display image file and pixel size: `xray.image` when present, else the ANN-65 fields. */
export function xrayImage(m: Manifest): { file: string; width: number; height: number } {
  const im = xrayInfo(m).image
  if (im?.file) return im
  return { file: typeof m.image === 'string' ? m.image : 'xray.png', width: m.dimensions?.columns ?? 0, height: m.dimensions?.rows ?? 0 }
}

/**
 * Physical width / height of the image, for the plane's aspect ratio only. Non-square pixels are corrected with the
 * row / column spacing; no size is ever derived from it.
 */
export function physicalAspect(m: Manifest): number {
  const { width, height } = xrayImage(m)
  if (!width || !height) return 1
  const sp = m.pixel_spacing_mm
  const [row, col] = Array.isArray(sp) && sp.length === 2 && sp[0] > 0 && sp[1] > 0 ? sp : [1, 1]
  return (width * col) / (height * row)
}

/** First letter of the PatientOrientation row direction ("A", "P", ...), or null when the tag is missing. */
export function orientationRow(x: XrayInfo): { row: string | null; column: string | null } {
  const po = x.PatientOrientation
  const parts = Array.isArray(po) ? po : typeof po === 'string' ? po.split('\\') : []
  const first = (s: string | undefined) => (s && /^[APLRHF]/i.test(s.trim()) ? s.trim()[0].toUpperCase() : null)
  return { row: first(parts[0]), column: first(parts[1]) }
}

/** Job id from the `job` query parameter or a `/results/{job}/` base. */
export function jobOf(base: string, job: string | null): string | null {
  if (job) return job
  const m = base.match(/\/results\/([0-9a-f]{12,64})\/?$/)
  return m ? m[1] : null
}

export async function confirmXray(job: string, choice: Choice): Promise<ConfirmResponse> {
  const r = await fetch(`/api/jobs/${job}/xray/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(choice),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok || !j?.xray_confirmed) throw new Error(typeof j?.detail === 'string' ? j.detail : '')
  return j as ConfirmResponse
}
