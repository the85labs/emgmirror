// Result-folder contract (S2 manifest version 1) and helpers.

import { mark } from './timings'

export type System = 'skeleton' | 'organs' | 'vessels' | 'muscles' | 'other'
export type MaterialKind = 'bone' | 'artery' | 'vein' | 'organ' | 'muscle'

export interface QC {
  watertight?: boolean | null
  self_intersections?: boolean | number | null
  hd95_mm?: number | null
  mean_dist_mm?: number | null
  volume_change_pct?: number | null
  cut_by_scan_edge?: boolean | null
  /** Minimum distance from any mask voxel center to a CT volume boundary, in mm. */
  minimum_scan_edge_distance_mm?: number | null
}

export interface StructureEntry {
  id: string
  name: string
  label?: number
  display?: unknown
  rgb: [number, number, number]
  files: { glb?: string; stl?: string; '3mf'?: string }
  volume_ml?: number | null
  surface_area_cm2?: number | null
  qc?: QC
  /** Source-reference coverage, distinct from model processing status and mesh QC. */
  source_status?: 'complete' | 'partial' | 'unknown'
  source_status_reason?: string
}

/** De-identified study identifiers (proposed S2 key `study`). */
export interface StudyInfo {
  study_date?: string | null
  series_description?: string | null
  /** hash of the source CT (hex), shown shortened */
  study_hash?: string | null
}

/** Sanitized execution summary. It reports work performed, not complete anatomy coverage. */
export interface PartialReason {
  code: 'model_unavailable' | 'model_failed' | string
  source?: string
  /** display names of the catalog anatomy whose scheduled model did not complete */
  structures?: string[]
  message: string
}

export interface ProcessingSummary {
  profile?: string
  detected_regions?: Record<string, number>
  planned_regions?: Record<string, number>
  planned_models?: string[]
  model_runs?: Array<{ source: string; status: string; seconds?: number }>
  /** true when some scheduled work did not run or failed; the reasons say what */
  partial?: boolean
  partial_reasons?: PartialReason[]
  anatomy_coverage?: Array<{
    anatomy_id: string
    label_id: number
    name: string
    laterality: 'left' | 'right' | 'not_applicable'
    status: 'segmented' | 'partial' | 'not_scheduled' | 'unavailable' | 'failed' | 'not_detected'
    capable_models: string[]
    scheduled_models: string[]
    completed_models: string[]
    failed_models: string[]
    unavailable_models?: string[]
    field_of_view_status?: 'not_assessed'
  }>
  geometry?: Record<string, unknown>
  warnings?: string[]
}

export type AnalysisStatus = 'not_scheduled' | 'unavailable' | 'failed' | 'partial' | 'complete'

export interface AnalysisReference {
  file: string
}

export interface AnalysisFinding {
  finding_id: string
  finding_type: string
  anatomy_id?: string
  region_id: string
  assertion: 'present' | 'absent' | 'uncertain' | 'not_assessed'
  summary: string
  source: { kind: 'model' | 'human'; id: string; version?: string; task_id?: string }
  review_status: 'unreviewed' | 'reviewed' | 'disagreement' | 'adjudicated'
  review_coverage: 'complete' | 'partial' | 'unknown'
  evidence: {
    volume_id: 'ct'
    coordinate_frame: 'LPS-mm'
    point_xyz_mm: [number, number, number]
    extent_xyz_mm?: [number, number, number]
  }
}

export interface AnalysisResult {
  version: 1
  status: AnalysisStatus
  runs: Array<{
    task_id: string
    model_id?: string
    model_version?: string
    status: AnalysisStatus
    regions?: string[]
    warnings?: string[]
  }>
  findings: AnalysisFinding[]
  warnings?: string[]
}

export interface Manifest {
  version: number
  units: string
  axes: string
  lps_to_gltf: number[][]
  structures: StructureEntry[]
  /** Absent on volume-only results (`kind: "volume_only"`, e.g. MR), which have no 3D model. */
  combined?: {
    web: string
    /** light copy of `web` for the first picture on screen (display only); older results do not have it */
    first?: string
    print?: string
  }
  volumes?: { ct?: string; labels?: string; ct_preview?: string; labels_preview?: string; model_input?: string; labels_model_grid?: string; ct_render?: string; ct_small?: string; image?: string }
  /** Content hash of each result file, added by the upload server (DW-2): request `<file>?v=<hash>` (immutable). */
  file_versions?: Record<string, string>
  /** mesher self-checks; `laterality_inconsistent` names left/right structures found on the wrong side */
  self_checks?: { laterality_inconsistent?: string[] }
  /** 'volume_only' for results shown as a volume without segmentation or meshes (MR); 'xray_2d' for a single X-ray. */
  kind?: string
  /** X-ray results (`kind: "xray_2d"`): the display image file, its size, and the reference-anatomy note. */
  image?: string
  dimensions?: { rows: number; columns: number }
  pixel_spacing_mm?: number[] | null
  reference_anatomy?: { patient_specific_3d: boolean; note: string }
  /** MR series classification: a bare value or the classifier record `{classification, rule, measured, ...}`. */
  classification?: MrClassification | { classification?: MrClassification } | null
  /** Data-driven display window for non-HU images. */
  display_window_hints?: DisplayWindowHints | null
  intensity_units?: string | null
  /** Plain-language notices to show next to the images (e.g. "Limited 3D: this series is not volumetric"). */
  warnings?: string[]
  /** 'complete' on upload results written after meshing; 'draft' on the coarse CPU draft (`draft/manifest.json`,
   * ANN-73); absent on older results. */
  stage?: 'complete' | 'draft'
  /** Present on draft results only: how coarse the draft is and which model made it. */
  draft?: DraftInfo
  /** Imaging modality of `volumes.ct`; absent means CT. */
  modality?: string
  /** Free-form provenance. `source.kind` ("pipeline" | "reference") says where the meshes come from, see {@link meshSource}. */
  source?: Record<string, string>
  /** Set by the S2 mesher (`emgmirror.ctmesh <version>`). */
  generator?: string
  study?: StudyInfo
  /** Intake adapter and source-to-canonical geometry record, when produced by upload processing. */
  intake?: Record<string, unknown>
  /** Planner and per-model results retained from the segmentation pipeline. */
  processing?: ProcessingSummary
  /** Optional region-aware finding analysis sidecar; independent of segmentation. */
  analysis?: AnalysisReference
}

export interface DraftInfo {
  resolution_mm: number
  source: string
}

export type MrClassification = 'volumetric' | '2d_multislice'

export interface DisplayWindowHints {
  method?: string
  low?: number
  high?: number
  centre?: number
  width?: number
}

/**
 * Preview written by the upload app right after intake (`preview.json`), before segmentation and
 * meshing. It has a volume but no structures or meshes.
 */
export interface Preview {
  version: 1
  stage: 'preview'
  modality?: string
  /** `ct_render` is a display-only, block-averaged copy (at most 256 voxels per axis) for the 3D volume render.
   * `ct_preview` (large scans only) is a display copy of at most 512 voxels per axis for the slice views. */
  volumes: { ct: string; ct_render?: string; ct_preview?: string; ct_small?: string }
  /** Content hash of each result file (DW-2), as in {@link Manifest.file_versions}. */
  file_versions?: Record<string, string>
  grid?: Record<string, unknown>
  render_volume?: Record<string, unknown>
  intake?: Record<string, unknown> | null
  /** Plain-language notices to show next to the images while the model is built (e.g. an HU scale correction). */
  warnings?: string[]
  study?: StudyInfo
}

/** `GET /api/jobs/{job}` as the viewer uses it. */
/** Failure classes reported by the server (``ctapp/failures.py``). Only ``input_refused`` is about the scan. */
export type ErrorClass = 'input_refused' | 'out_of_memory' | 'timeout' | 'model_unavailable' | 'internal'

export interface JobStatus {
  state: 'uploading' | 'queued' | 'running' | 'done' | 'failed'
  step: string
  error?: string
  error_class?: ErrorClass
  /** suggested next step, e.g. "Retry later, or upload a smaller series." */
  action?: string | null
  /** false when retrying the same upload gives the same answer (refused input) */
  retryable?: boolean
  preview?: { ready: boolean; file: string; url: string; seconds?: number }
  /** CPU draft bones (ANN-73): `file` is relative to the result folder, e.g. `draft/manifest.json`. */
  draft?: { ready: boolean; file?: string; url?: string; seconds?: number; error_class?: ErrorClass }
  /** ANN-86: "owner", or "shared" when the case was shared with the signed-in user (view only) */
  access?: 'owner' | 'shared'
  created?: number
  /** what intake found: "CT", "MR" or "xray"; a refused X-ray (photo, X-ray DICOM) is also marked "xray" */
  kind?: string
}

/** One structure as the viewer uses it. */
export interface Structure {
  id: string
  name: string
  label: number
  system: System
  material: MaterialKind
  rgb: [number, number, number]
  files: StructureEntry['files']
  volumeMl: number | null
  areaCm2: number | null
  qc: QC
  sourceStatus?: 'complete' | 'partial' | 'unknown'
  sourceStatusReason?: string
}

export const SYSTEM_ORDER: System[] = ['skeleton', 'organs', 'vessels', 'muscles', 'other']
export const SYSTEM_LABEL: Record<System, string> = {
  skeleton: 'Skeleton',
  organs: 'Organs',
  vessels: 'Blood vessels',
  muscles: 'Muscles',
  other: 'Other',
}

/** Infer system and material from a structure id when `display` does not say. */
export function inferKind(id: string): { system: System; material: MaterialKind } {
  const n = id.toLowerCase()
  if (/^(body_|skin|subcutaneous_fat|torso_fat)/.test(n)) return { system: 'other', material: 'organ' }
  if (/(vertebra|rib|sacrum|hip|femur|humerus|scapula|clavic|skull|sternum|costal|bone|tibia|fibula|radius|ulna|patella|pelvis|mandible|carpal|tarsal|phalan)/.test(n))
    return { system: 'skeleton', material: 'bone' }
  if (/(aorta|artery|arteries|trunk|carotid|subclavian)/.test(n)) return { system: 'vessels', material: 'artery' }
  if (/(vena|vein|portal|sinus)/.test(n)) return { system: 'vessels', material: 'vein' }
  if (/(muscle|gluteus|autochthon|iliopsoas|psoas|erector)/.test(n)) return { system: 'muscles', material: 'muscle' }
  return { system: 'organs', material: 'organ' }
}

function kindFromDisplay(display: unknown, id: string): { system: System; material: MaterialKind } {
  const inferred = inferKind(id)
  if (display && typeof display === 'object') {
    const d = display as Record<string, unknown>
    const system = SYSTEM_ORDER.includes(d.system as System) ? (d.system as System) : inferred.system
    const mats: MaterialKind[] = ['bone', 'artery', 'vein', 'organ', 'muscle']
    const material = mats.includes(d.material as MaterialKind) ? (d.material as MaterialKind) : inferred.material
    return { system, material }
  }
  if (typeof display === 'string') {
    const s = display.toLowerCase()
    for (const sys of SYSTEM_ORDER) if (s.includes(sys.replace(/s$/, ''))) return { ...inferred, system: sys }
  }
  return inferred
}

export function normalise(m: Manifest): Structure[] {
  return m.structures.map((s, i) => {
    // S2 mesher output: id = label value (number), name = code (also the GLB node name), display = readable name
    const raw = s as unknown as { id: string | number; name?: string; display?: unknown; label?: number }
    const numeric = typeof raw.id === 'number'
    const code = numeric ? String(raw.name ?? raw.id) : String(raw.id)
    const readable = numeric ? (typeof raw.display === 'string' ? raw.display : code) : s.name || code
    const { system, material } = kindFromDisplay(numeric ? null : s.display, code)
    return {
      id: code,
      name: readable,
      label: typeof raw.label === 'number' ? raw.label : numeric ? (raw.id as number) : i + 1,
      system,
      material,
      rgb: s.rgb,
      files: s.files ?? {},
      volumeMl: s.volume_ml ?? null,
      areaCm2: s.surface_area_cm2 ?? null,
      qc: s.qc ?? {},
      sourceStatus: s.source_status,
      sourceStatusReason: s.source_status_reason,
    }
  })
}

export async function loadManifest(base: string): Promise<Manifest> {
  const r = await fetch(join(base, 'manifest.json'))
  if (!r.ok) throw new Error(`Could not read the result (manifest.json: HTTP ${r.status}).`)
  const m = (await r.json()) as Manifest
  if (m.version !== 1) throw new Error(`This result uses format version ${m.version}; this viewer reads version 1.`)
  mark('manifestLoaded')
  return m
}

export async function loadPreview(base: string): Promise<Preview> {
  const r = await fetch(join(base, 'preview.json'))
  if (!r.ok) throw new Error(`Could not read the result (preview.json: HTTP ${r.status}).`)
  const p = (await r.json()) as Preview
  if (p.version !== 1 || p.stage !== 'preview' || typeof p.volumes?.ct !== 'string') throw new Error('The preview does not match the supported format.')
  mark('manifestLoaded')
  return p
}

/** Folder of the draft result inside the result folder (meshes are relative to it). */
export const DRAFT_DIR = 'draft/'

/** The coarse draft model published before the full-quality one (ANN-73). */
export async function loadDraft(base: string): Promise<Manifest> {
  const r = await fetch(join(base, DRAFT_DIR + 'manifest.json'), { cache: 'no-store' })
  if (!r.ok) throw new Error(`Could not read the draft (HTTP ${r.status}).`)
  const m = (await r.json()) as Manifest
  if (m.version !== 1 || m.stage !== 'draft' || !hasModel(m)) throw new Error('The draft does not match the supported format.')
  return m
}

/** Job ids are 24 lowercase hex characters (see ctapp.server). */
export function validJob(job: string | null): string | null {
  return job && /^[0-9a-f]{24}$/.test(job) ? job : null
}

/** Re-queue a failed job from its stored upload (``POST /api/jobs/{job}/retry``). */
export async function retryJob(job: string): Promise<void> {
  const r = await fetch(`/api/jobs/${job}/retry`, { method: 'POST' })
  if (!r.ok) {
    const j = await r.json().catch(() => ({}))
    throw new Error(j.detail || `Retry failed (HTTP ${r.status}).`)
  }
}

export async function loadJob(job: string): Promise<JobStatus | null> {
  const r = await fetch(`/api/jobs/${job}`, { cache: 'no-store' })
  if (r.status === 404) return null
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return (await r.json()) as JobStatus
}

/** True when HU windows apply (CT); results without a modality are CT. */
export function isCT(modality: string | undefined): boolean {
  return !modality || modality.toUpperCase() === 'CT'
}

/** Where a result's 3D shapes come from: our segmentation and meshing pipeline, or a reference dataset's own surfaces. */
export type MeshSourceKind = 'pipeline' | 'reference' | 'unknown'

/**
 * Mesh provenance for user-facing wording (ANN-26). An explicit `source.kind` wins; otherwise a manifest written
 * by the S2 mesher (`generator: "emgmirror.ctmesh ..."`) or completed by the upload app (`stage: "complete"`) is
 * ours, and one that names a source `dataset` is reference data. Anything else is `unknown` (neutral wording).
 */
export function meshSource(m: Manifest | null | undefined): MeshSourceKind {
  if (!m) return 'unknown'
  const kind = m.source?.kind
  if (kind === 'pipeline' || kind === 'reference') return kind
  if (typeof m.generator === 'string' && m.generator.startsWith('emgmirror.')) return 'pipeline'
  if (m.stage === 'complete') return 'pipeline'
  if (m.source?.dataset) return 'reference'
  return 'unknown'
}

/** True when the result has a 3D model to show. */
export function hasModel(m: Manifest | null): m is Manifest & { combined: { web: string; first?: string; print?: string } } {
  return !!m && m.kind !== 'volume_only' && typeof m.combined?.web === 'string' && !!m.combined.web
}

/** What the viewer needs to know about the scan, from the final manifest or, before it, the preview. */
export interface ScanInfo {
  ct: boolean
  /** final result without a 3D model */
  volumeOnly: boolean
  classification: MrClassification | null
  /** initial contrast as low/high display values (non-HU images only) */
  range: { low: number; high: number } | null
  warnings: string[]
}

function classificationOf(v: unknown): MrClassification | null {
  const c = v && typeof v === 'object' ? (v as { classification?: unknown }).classification : v
  return c === 'volumetric' || c === '2d_multislice' ? c : null
}

/** Display range from window hints: centre/width when given, otherwise low/high. */
export function hintRange(h: DisplayWindowHints | null | undefined): { low: number; high: number } | null {
  if (!h || typeof h !== 'object') return null
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  if (ok(h.centre) && ok(h.width) && h.width > 0) return { low: h.centre - h.width / 2, high: h.centre + h.width / 2 }
  if (ok(h.low) && ok(h.high) && h.high > h.low) return { low: h.low, high: h.high }
  return null
}

export function scanInfo(m: Manifest | null, p: Preview | null): ScanInfo {
  const intake = (m?.intake ?? p?.intake ?? null) as Record<string, unknown> | null
  const ct = isCT(m?.modality ?? p?.modality)
  return {
    ct,
    volumeOnly: !!m && !hasModel(m),
    classification: classificationOf(m?.classification ?? intake?.mr_classification),
    range: ct ? null : hintRange((m?.display_window_hints ?? intake?.display_window_hints) as DisplayWindowHints | undefined),
    warnings: ((m ? m.warnings : p?.warnings) ?? []).filter((w): w is string => typeof w === 'string' && !!w.trim()),
  }
}

export async function loadAnalysis(base: string, file: string): Promise<AnalysisResult> {
  const segments = file.replace(/\\/g, '/').split('/')
  if (!file || file.startsWith('/') || file.includes(':') || segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('The analysis result path is invalid.')
  }
  const r = await fetch(join(base, file))
  if (!r.ok) throw new Error(`Could not read the analysis result (${file}: HTTP ${r.status}).`)
  const value: unknown = await r.json()
  if (!value || typeof value !== 'object') throw new Error('The analysis result is not an object.')
  const doc = value as Partial<AnalysisResult>
  const statuses: AnalysisStatus[] = ['not_scheduled', 'unavailable', 'failed', 'partial', 'complete']
  if (doc.version !== 1 || !statuses.includes(doc.status as AnalysisStatus) || !Array.isArray(doc.runs) || !Array.isArray(doc.findings)) {
    throw new Error('The analysis result does not match the supported contract.')
  }
  const validFindings = doc.findings.every((f) =>
    !!f && typeof f.finding_id === 'string' && typeof f.finding_type === 'string' &&
    typeof f.region_id === 'string' && typeof f.summary === 'string' &&
    ['present', 'absent', 'uncertain', 'not_assessed'].includes(f.assertion) &&
    !!f.source && ['model', 'human'].includes(f.source.kind) && typeof f.source.id === 'string' &&
    ['unreviewed', 'reviewed', 'disagreement', 'adjudicated'].includes(f.review_status) &&
    ['complete', 'partial', 'unknown'].includes(f.review_coverage) &&
    (f.assertion !== 'absent' || (f.source.kind === 'human' && f.review_status !== 'unreviewed' && f.review_status !== 'disagreement' && f.review_coverage === 'complete')) &&
    !!f.evidence && f.evidence.volume_id === 'ct' && f.evidence.coordinate_frame === 'LPS-mm' &&
    Array.isArray(f.evidence.point_xyz_mm) && f.evidence.point_xyz_mm.length === 3 &&
    f.evidence.point_xyz_mm.every(Number.isFinite),
  )
  const validRuns = doc.runs.every((run) =>
    !!run && typeof run.task_id === 'string' && statuses.includes(run.status) &&
    (run.model_id === undefined || typeof run.model_id === 'string') &&
    (run.regions === undefined || (Array.isArray(run.regions) && run.regions.every((region) => typeof region === 'string'))),
  )
  const validWarnings = doc.warnings === undefined || (Array.isArray(doc.warnings) && doc.warnings.every((warning) => typeof warning === 'string'))
  if (!validFindings || !validRuns || !validWarnings) throw new Error('The analysis result contains invalid run, finding, or evidence data.')
  return doc as AnalysisResult
}

export function join(base: string, path: string): string {
  if (/^(https?:)?\/\//.test(path) || path.startsWith('/')) return path
  return base.replace(/\/?$/, '/') + path
}

/** Short QC notes shown as badges. Plain language; no clinical meaning. */
export function qcBadges(qc: QC): { text: string; tone: 'warn' | 'info' }[] {
  const out: { text: string; tone: 'warn' | 'info' }[] = []
  if (qc.cut_by_scan_edge) out.push({ text: 'Cut by scan edge', tone: 'warn' })
  else if (typeof qc.minimum_scan_edge_distance_mm === 'number' && qc.minimum_scan_edge_distance_mm <= 5) {
    out.push({ text: `Near scan edge (${qc.minimum_scan_edge_distance_mm.toFixed(1)} mm)`, tone: 'warn' })
  }
  if (qc.watertight === false) out.push({ text: 'Surface has gaps', tone: 'warn' })
  if (qc.self_intersections) out.push({ text: 'Self-intersecting surface', tone: 'warn' })
  if (typeof qc.hd95_mm === 'number' && qc.hd95_mm > 2) out.push({ text: `Shape deviates up to ${qc.hd95_mm.toFixed(1)} mm`, tone: 'info' })
  return out
}
