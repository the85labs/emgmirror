// Synthetic upload results for the care-moment tests (ANN-86 DW-5): a small CT with a bright box, its label map
// and a GLB of the box, served at /results/<job>/ with a job status at /api/jobs/<job>. No patient data.
import type { Page, Route } from '@playwright/test'
import zlib from 'node:zlib'
import { lpsToGltf, type Vec3 } from '../src/lib/coords'

export const LPS_TO_GLTF = [
  [0.001, 0, 0, 0],
  [0, 0, 0.001, 0],
  [0, -0.001, 0, 0],
  [0, 0, 0, 1],
]
const DIMS: Vec3 = [40, 48, 56]
const SPACING: Vec3 = [2, 2, 2.5]
const ORIGIN_RAS: Vec3 = [-39, -47, -68.75]
const DIRECTION = [-1, 0, 0, 0, -1, 0, 0, 0, 1]

export interface Box {
  min: Vec3
  max: Vec3
}

const voxLps = (x: number, y: number, z: number): Vec3 => [-(ORIGIN_RAS[0] + x * SPACING[0]), -(ORIGIN_RAS[1] + y * SPACING[1]), ORIGIN_RAS[2] + z * SPACING[2]]
const inBox = (b: Box, p: Vec3) => p.every((v, a) => v >= b.min[a] && v <= b.max[a])

function nifti(datatype: 2 | 4, value: (x: number, y: number, z: number) => number): Buffer {
  const [nx, ny, nz] = DIMS
  const bytes = datatype === 4 ? 2 : 1
  const hdr = Buffer.alloc(352)
  hdr.writeInt32LE(348, 0)
  ;[3, nx, ny, nz, 1, 1, 1, 1].forEach((v, i) => hdr.writeInt16LE(v, 40 + i * 2))
  hdr.writeInt16LE(datatype, 70)
  hdr.writeInt16LE(bytes * 8, 72)
  ;[1, ...SPACING, 1, 1, 1, 1].forEach((v, i) => hdr.writeFloatLE(v, 76 + i * 4))
  hdr.writeFloatLE(352, 108)
  hdr.writeFloatLE(1, 112)
  hdr.writeUInt8(2, 123)
  hdr.writeInt16LE(1, 254)
  ;[SPACING[0], 0, 0, ORIGIN_RAS[0]].forEach((v, i) => hdr.writeFloatLE(v, 280 + i * 4))
  ;[0, SPACING[1], 0, ORIGIN_RAS[1]].forEach((v, i) => hdr.writeFloatLE(v, 296 + i * 4))
  ;[0, 0, SPACING[2], ORIGIN_RAS[2]].forEach((v, i) => hdr.writeFloatLE(v, 312 + i * 4))
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(nx * ny * nz * bytes)
  let k = 0
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const v = value(x, y, z)
        if (bytes === 2) data.writeInt16LE(v, 2 * k++)
        else data.writeUInt8(v, k++)
      }
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

function boxGlb(box: Box): Buffer {
  const corners: Vec3[] = []
  for (let i = 0; i < 8; i++) corners.push([i & 1 ? box.max[0] : box.min[0], i & 2 ? box.max[1] : box.min[1], i & 4 ? box.max[2] : box.min[2]])
  const pos = new Float32Array(corners.flatMap((c) => lpsToGltf(LPS_TO_GLTF, c)))
  const idx = new Uint16Array([0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3])
  const min = [0, 1, 2].map((a) => Math.min(...[...Array(8)].map((_, i) => pos[i * 3 + a])))
  const max = [0, 1, 2].map((a) => Math.max(...[...Array(8)].map((_, i) => pos[i * 3 + a])))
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
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min, max },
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

export interface SyntheticCase {
  job: string
  ct: Buffer
  labels: Buffer
  glb: Buffer
  manifest: object
  status: object
}

/** A finished synthetic CT case; `box` is where the bright block sits (LPS mm). */
export function syntheticCase(job: string, box: Box, opts: { access?: 'owner' | 'shared'; name?: string } = {}): SyntheticCase {
  const ct = nifti(4, (x, y, z) => {
    const p = voxLps(x, y, z)
    return inBox(box, p) ? 900 : Math.hypot(p[0] / 36, p[1] / 44, p[2] / 66) < 1 ? 40 : -1000
  })
  const labels = nifti(2, (x, y, z) => (inBox(box, voxLps(x, y, z)) ? 1 : 0))
  const origin: Vec3 = [-ORIGIN_RAS[0], -ORIGIN_RAS[1], ORIGIN_RAS[2]]
  const intake = {
    adapter: 'simpleitk-volume',
    dimensions_xyz: DIMS,
    spacing_mm_xyz: SPACING,
    origin_mm: origin,
    direction: DIRECTION,
    canonical_dimensions_xyz: DIMS,
    canonical_spacing_mm_xyz: SPACING,
    canonical_origin_mm: origin,
    canonical_direction: DIRECTION,
  }
  return {
    job,
    ct,
    labels,
    glb: boxGlb(box),
    manifest: {
      version: 1,
      units: 'm',
      axes: 'glTF (+Y up, from patient LPS)',
      lps_to_gltf: LPS_TO_GLTF,
      stage: 'complete',
      modality: 'CT',
      structures: [{ id: 'block', name: opts.name ?? 'Test block', label: 1, display: { system: 'skeleton', material: 'bone' }, rgb: [230, 220, 200], files: {} }],
      combined: { web: 'combined_web.glb' },
      volumes: { ct: 'ct.nii.gz', labels: 'labels.nii.gz' },
      intake,
      study: { study_date: null, series_description: 'Synthetic test block', study_hash: job.slice(0, 12) },
    },
    status: { state: 'done', step: 'done', kind: 'CT', created: 1765400000, access: opts.access ?? 'owner', steps: [] },
  }
}

/** Serve these cases (and 404 for any other job), plus `GET /api/config` with `sharing`. */
export async function serveCases(page: Page, cases: SyntheticCase[], config: { sharing?: boolean } = {}) {
  const byJob = new Map(cases.map((c) => [c.job, c]))
  await page.route((url) => url.pathname.startsWith('/results/') || url.pathname.startsWith('/api/jobs/'), (r: Route) => {
    const path = new URL(r.request().url()).pathname
    const job = path.split('/')[path.startsWith('/results/') ? 2 : 3]
    const c = byJob.get(job)
    if (!c) return r.fulfill({ status: 404, json: { detail: 'not found' } })
    if (path.startsWith('/api/jobs/')) return r.fulfill({ json: c.status })
    const name = path.split('/').pop()!
    if (name === 'manifest.json') return r.fulfill({ json: c.manifest })
    if (name === 'ct.nii.gz') return r.fulfill({ body: c.ct, contentType: 'application/octet-stream' })
    if (name === 'labels.nii.gz') return r.fulfill({ body: c.labels, contentType: 'application/octet-stream' })
    if (name === 'combined_web.glb') return r.fulfill({ body: c.glb, contentType: 'model/gltf-binary' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: null, auth: 'proxy', sharing: !!config.sharing, cache_key: CACHE_KEY } }))
}

/** the signed-in user's cache key (`/api/config`): names the browser cache that holds their pinned cases */
export const CACHE_KEY = 'testuser00000001'
export const JOB_A = 'a1a1a1a1a1a1a1a1a1a1a1a1'
export const JOB_B = 'b2b2b2b2b2b2b2b2b2b2b2b2'
export const BOX_A: Box = { min: [-20, -25, -40], max: [16, 25, 40] }
export const BOX_B: Box = { min: [-14, -18, -30], max: [22, 20, 34] }
