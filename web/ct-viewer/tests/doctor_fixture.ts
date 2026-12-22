// Synthetic scans for the doctor tools tests (ANN-85). No patient data: every volume is generated here.
//
// The NIfTI files carry an explicit sform (voxel index -> RAS mm), so a scan can have anisotropic spacing and an
// oblique direction. The expected physical positions are computed here from that affine on its own (no viewer
// code), so the tests check the viewer against an independent reference.
import zlib from 'node:zlib'
import type { Page, Route } from '@playwright/test'

export type V3 = [number, number, number]

export interface SynthGrid {
  dims: V3
  spacing: V3
  /** 3x3 rotation (row-major), RAS frame; columns are the directions of the index axes */
  rot: number[][]
  /** RAS mm of voxel (0, 0, 0) */
  originRas: V3
}

/** RAS mm of a (continuous) voxel index. */
export function voxRas(g: SynthGrid, ijk: V3): V3 {
  const s = [ijk[0] * g.spacing[0], ijk[1] * g.spacing[1], ijk[2] * g.spacing[2]]
  return [0, 1, 2].map((r) => g.originRas[r] + g.rot[r][0] * s[0] + g.rot[r][1] * s[1] + g.rot[r][2] * s[2]) as V3
}
export const rasToLps = (p: V3): V3 => [-p[0], -p[1], p[2]]
export const voxLps = (g: SynthGrid, ijk: V3): V3 => rasToLps(voxRas(g, ijk))
export const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
export function angle(a: V3, v: V3, c: V3): number {
  const u = [a[0] - v[0], a[1] - v[1], a[2] - v[2]], w = [c[0] - v[0], c[1] - v[1], c[2] - v[2]]
  const cos = (u[0] * w[0] + u[1] * w[1] + u[2] * w[2]) / (Math.hypot(...u) * Math.hypot(...w))
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI
}

export function rotZ(deg: number): number[][] {
  const t = (deg * Math.PI) / 180
  return [
    [Math.cos(t), -Math.sin(t), 0],
    [Math.sin(t), Math.cos(t), 0],
    [0, 0, 1],
  ]
}

/** Gzipped NIfTI-1 (int16) with the grid's sform. */
export function nifti(g: SynthGrid, value: (i: number, j: number, k: number) => number): Buffer {
  const [nx, ny, nz] = g.dims
  const hdr = Buffer.alloc(352)
  hdr.writeInt32LE(348, 0)
  ;[3, nx, ny, nz, 1, 1, 1, 1].forEach((v, i) => hdr.writeInt16LE(v, 40 + i * 2))
  hdr.writeInt16LE(4, 70) // DT_INT16
  hdr.writeInt16LE(16, 72)
  ;[1, ...g.spacing, 1, 1, 1, 1].forEach((v, i) => hdr.writeFloatLE(v, 76 + i * 4))
  hdr.writeFloatLE(352, 108)
  hdr.writeFloatLE(1, 112)
  hdr.writeUInt8(2, 123) // mm
  hdr.writeInt16LE(1, 254) // sform_code
  for (let r = 0; r < 3; r++) {
    const row = [g.rot[r][0] * g.spacing[0], g.rot[r][1] * g.spacing[1], g.rot[r][2] * g.spacing[2], g.originRas[r]]
    row.forEach((v, c) => hdr.writeFloatLE(v, 280 + r * 16 + c * 4))
  }
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(nx * ny * nz * 2)
  let n = 0
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) data.writeInt16LE(value(i, j, k), 2 * n++)
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

/** Marker cubes (half-width `r` voxels in i and j, one voxel in k) of distinct values on a dark background. */
export function markerScan(g: SynthGrid, markers: { ijk: V3; value: number }[], r = 2): Buffer {
  return nifti(g, (i, j, k) => {
    for (const m of markers) if (k === m.ijk[2] && Math.abs(i - m.ijk[0]) <= r && Math.abs(j - m.ijk[1]) <= r) return m.value
    return -1000
  })
}

export const JOB = 'abcdef0123456789abcdef02'

export function volumeOnlyManifest(modality = 'CT') {
  return {
    version: 1,
    units: 'm',
    axes: 'LPS',
    lps_to_gltf: [[0.001, 0, 0, 0], [0, 0, 0.001, 0], [0, -0.001, 0, 0], [0, 0, 0, 1]],
    kind: 'volume_only',
    modality,
    classification: { classification: 'volumetric', rule: 'synthetic', measured: {} },
    structures: [],
    volumes: { ct: 'ct.nii.gz' },
    warnings: [],
    processing: { segmentation: 'skipped', meshing: 'skipped', reason: 'synthetic test scan', warnings: [] },
    study: { study_date: null, series_description: 'Synthetic markers', study_hash: 'synthetic0123abcd' },
  }
}

export interface WorkspaceStub {
  doc: Record<string, unknown> | null
  puts: Record<string, unknown>[]
}

/** Stub the job API (status + workspace) and the result folder `/results/<JOB>/`. */
export async function stubJob(page: Page, files: Record<string, Buffer | object>, initial: Record<string, unknown> | null = null): Promise<WorkspaceStub> {
  const ws: WorkspaceStub = { doc: initial, puts: [] }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'done', step: 'done', kind: 'CT' } }))
  await page.route(`**/api/jobs/${JOB}/workspace`, async (r: Route) => {
    if (r.request().method() === 'PUT') {
      const body = r.request().postDataJSON() as Record<string, unknown>
      ws.puts.push(body)
      ws.doc = body
      return r.fulfill({ json: { ok: true, saved_at: new Date().toISOString() } })
    }
    return r.fulfill({ json: ws.doc ?? { version: 1, measurements: [], annotations: [], bookmarks: [] } })
  })
  await page.route((url) => url.pathname.startsWith(`/results/${JOB}/`), (r: Route) => {
    const name = new URL(r.request().url()).pathname.slice(`/results/${JOB}/`.length)
    const f = files[name]
    if (!f) return r.fulfill({ status: 404, body: '' })
    if (Buffer.isBuffer(f)) return r.fulfill({ body: f, contentType: 'application/octet-stream' })
    return r.fulfill({ json: f })
  })
  return ws
}

export const LPS_TO_GLTF = [
  [0.001, 0, 0, 0],
  [0, 0, 0.001, 0],
  [0, -0.001, 0, 0],
  [0, 0, 0, 1],
]
const toGltf = (p: V3): V3 => [0.001 * p[0], 0.001 * p[2], -0.001 * p[1]]

/** A GLB with one box mesh "block" spanning `min`..`max` (LPS mm), vertices in glTF metres. */
export function boxGlb(min: V3, max: V3): Buffer {
  const corners: V3[] = []
  for (let i = 0; i < 8; i++) corners.push([i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]])
  const pos = new Float32Array(corners.flatMap(toGltf))
  const idx = new Uint16Array([0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3])
  const lo = [0, 1, 2].map((a) => Math.min(...[...Array(8)].map((_, i) => pos[i * 3 + a])))
  const hi = [0, 1, 2].map((a) => Math.max(...[...Array(8)].map((_, i) => pos[i * 3 + a])))
  const bin = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(idx.buffer)])
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'block', mesh: 0 }],
    meshes: [{ name: 'block', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength, target: 34962 },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: lo, max: hi },
      { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
    ],
  }
  const pad = (b: Buffer, fill: number) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)])
  const j = pad(Buffer.from(JSON.stringify(json)), 0x20)
  const b = pad(bin, 0)
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8)
  const chunk = (data: Buffer, type: number) => {
    const h = Buffer.alloc(8)
    h.writeUInt32LE(data.length, 0)
    h.writeUInt32LE(type, 4)
    return Buffer.concat([h, data])
  }
  return Buffer.concat([head, chunk(j, 0x4e4f534a), chunk(b, 0x004e4942)])
}

/** A CT with a model: a dense block (LPS `min`..`max`) in a 40 x 48 x 56 grid of 2 x 2 x 2.5 mm, and its GLB. */
export function blockResult(min: V3, max: V3) {
  const g: SynthGrid = { dims: [40, 48, 56], spacing: [2, 2, 2.5], rot: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], originRas: [-39, -47, -68.75] }
  const inBox = (p: V3) => p.every((v, a) => v >= min[a] && v <= max[a])
  const ct = nifti(g, (i, j, k) => (inBox(voxLps(g, [i, j, k])) ? 900 : -1000))
  const labels = nifti(g, (i, j, k) => (inBox(voxLps(g, [i, j, k])) ? 1 : 0))
  const grid = { dims: g.dims, spacing: g.spacing, origin: voxLps(g, [0, 0, 0]), direction: [-1, 0, 0, 0, -1, 0, 0, 0, 1] }
  const intake = {
    dimensions_xyz: grid.dims, spacing_mm_xyz: grid.spacing, origin_mm: grid.origin, direction: grid.direction,
    canonical_dimensions_xyz: grid.dims, canonical_spacing_mm_xyz: grid.spacing, canonical_origin_mm: grid.origin, canonical_direction: grid.direction,
  }
  const manifest = {
    version: 1,
    units: 'm',
    axes: 'glTF (+Y up, from patient LPS)',
    lps_to_gltf: LPS_TO_GLTF,
    stage: 'complete',
    modality: 'CT',
    structures: [{ id: 'block', name: 'Test block', label: 1, display: { system: 'skeleton', material: 'bone' }, rgb: [230, 220, 200], files: {} }],
    combined: { web: 'combined_web.glb' },
    volumes: { ct: 'ct.nii.gz', labels: 'labels.nii.gz' },
    intake,
    study: { study_date: null, series_description: 'Synthetic test block', study_hash: 'synthblock000' },
  }
  return { 'manifest.json': manifest, 'ct.nii.gz': ct, 'labels.nii.gz': labels, 'combined_web.glb': boxGlb(min, max) }
}
