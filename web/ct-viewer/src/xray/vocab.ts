// X-ray region vocabulary (ANN-66/ANN-67). The single source of truth is `src/emgmirror/ctapp/xray_regions.json`,
// which the server resolver reads; the viewer never keeps a copy of it. It loads the vocabulary at run time from
// `GET /api/xray/regions` (`xray_confirm.vocabulary_payload()` on the server), so the confirm form, the highlight and
// the resolver can never disagree. tests/xray_units.spec.ts checks the rules below against the server's own
// `xray_regions.bones()` for every region and side.

export type Side = 'L' | 'R' | 'B'
export type ViewCode = 'AP' | 'PA' | 'LAT' | 'OBL' | 'OTHER'

/** One body area as `GET /api/xray/regions` sends it. */
export interface Region {
  id: string
  name: string
  /** "required": the form asks for a side; "none": midline, no side */
  laterality: 'required' | 'none'
  /** reference-skeleton structure ids; "{s}" is "left" / "right" */
  bones_template: string[]
  /** structures shown dimmed for context only (e.g. the thoracic spine on a chest X-ray) */
  dimmed_bones: string[]
  /** part of a long bone the camera frames, by id template (framing only) */
  focus?: Record<string, string>
  typical_views?: string[]
  partial?: boolean
}

export interface VocabularyPayload {
  version?: number
  regions: Region[]
  views?: { id: string; name: string }[]
  sides?: { id: string; name: string }[]
}

export const VIEW_CODES: ViewCode[] = ['AP', 'PA', 'LAT', 'OBL', 'OTHER']
export const SIDES: Side[] = ['L', 'R', 'B']
export const REGIONS_URL = '/api/xray/regions'

const fillsOf = (side: Side | null | undefined): string[] | null =>
  side === 'B' ? ['left', 'right'] : side === 'L' ? ['left'] : side === 'R' ? ['right'] : null

/** The vocabulary with the server's rules (`xray_regions.bones()`) for the viewer. */
export class Vocabulary {
  readonly regions: Region[]
  readonly byId: Record<string, Region>

  constructor(payload: VocabularyPayload) {
    if (!payload || !Array.isArray(payload.regions) || !payload.regions.length) throw new Error('empty X-ray region vocabulary')
    this.regions = payload.regions
    this.byId = Object.fromEntries(this.regions.map((r) => [r.id, r]))
  }

  needsSide = (region: string | null | undefined): boolean => !!region && this.byId[region]?.laterality === 'required'

  /**
   * Reference-skeleton structure ids for a region and side: the same rule as `xray_regions.bones()` on the server.
   * "L"/"R" fill `{s}`, "B" gives both sides; a paired region without a side throws (no default side).
   */
  bones(regionId: string, side: Side | null, { includeDimmed = true } = {}): string[] {
    const region = this.byId[regionId]
    if (!region) throw new Error(`unknown region ${regionId}`)
    const dimmed = new Set(region.dimmed_bones ?? [])
    const items = region.bones_template.filter((b) => includeDimmed || !dimmed.has(b))
    if (!items.some((i) => i.includes('{s}'))) return items
    const fills = fillsOf(side)
    if (!fills) throw new Error(`region ${regionId} needs a side (L, R or B)`)
    return fills.flatMap((f) => items.map((i) => i.replaceAll('{s}', f)))
  }

  /** Structures accented for a region and side: the region's bones without the dimmed context ones. */
  accentBones = (regionId: string, side: Side | null) => this.bones(regionId, side, { includeDimmed: false })

  /** Structures shown dimmed for context only. */
  contextBones = (regionId: string): string[] => [...(this.byId[regionId]?.dimmed_bones ?? [])]

  /** The part of a long bone the camera frames ("distal", "proximal"), by structure id, for a region and side. */
  focusOf(regionId: string, side: Side | null): Record<string, string> {
    const out: Record<string, string> = {}
    const fills = fillsOf(side) ?? []
    for (const [id, focus] of Object.entries(this.byId[regionId]?.focus ?? {})) {
      if (!id.includes('{s}')) out[id] = focus
      for (const f of fills) out[id.replaceAll('{s}', f)] = focus
    }
    return out
  }

  display = (regionId: string | null | undefined): string | null => (regionId ? this.byId[regionId]?.name ?? null : null)
}

/** A view value from the resolver ("AP", "PA", "LAT", "OBL", "unknown") as a form value; unknown stays empty. */
export function viewFromResolved(v: string | null | undefined): ViewCode | '' {
  return v === 'AP' || v === 'PA' || v === 'LAT' || v === 'OBL' ? v : ''
}

let pending: Promise<Vocabulary> | null = null

/** Load the vocabulary from the server once per page (a failed load can be retried). */
export function loadVocabulary(): Promise<Vocabulary> {
  if (!pending) {
    pending = fetch(REGIONS_URL, { headers: { accept: 'application/json' } })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      })
      .then((j) => new Vocabulary(j as VocabularyPayload))
    pending.catch(() => {
      pending = null
    })
  }
  return pending
}
