// Shared fixtures for the ANN-67 X-ray viewer tests. Everything is synthetic: generated PNGs and made-up header values.
// `xray.resolved` is computed by the real server resolver (`emgmirror.ctapp.xray_regions.resolve`) and the stubbed
// `GET /api/xray/regions` serves the real `xray_confirm.vocabulary_payload()`, so the viewer is tested against the same
// output the server sends. tests/xray_e2e.spec.ts runs the same flow against the real server, with no stubs.
import { expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import type { VocabularyPayload } from '../src/xray/vocab'

export const ROOT = path.join(import.meta.dirname, '..', '..', '..')
export const VOCAB_PATH = path.join(ROOT, 'src', 'emgmirror', 'ctapp', 'xray_regions.json')
export const JOB = 'abcdef0123456789abcdef67'
export const SHOTS = path.join(import.meta.dirname, '..', 'test-results', 'ann-67')
export const DEMO_GLB = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton', 'combined_web.glb')

const PY = process.env.CTAPP_PYTHON || 'python3'
/** Run Python code with the repository's `src` on the path; the code prints JSON. */
export function py<T>(code: string, input: unknown): T {
  const out = execFileSync(PY, ['-c', code], {
    input: JSON.stringify(input),
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'src') },
    encoding: 'utf8',
  })
  return JSON.parse(out) as T
}

/** The server's `GET /api/xray/regions` body (`xray_confirm.vocabulary_payload()`). */
export const VOCABULARY = py<VocabularyPayload>('import json\nfrom emgmirror.ctapp.xray_confirm import vocabulary_payload\nprint(json.dumps(vocabulary_payload()))', null)
export const VOCAB = VOCABULARY
export const SIDED = VOCAB.regions.filter((r) => r.laterality === 'required').map((r) => r.id)
export const MIDLINE = VOCAB.regions.filter((r) => r.laterality === 'none').map((r) => r.id)

/** The server resolver's output for each metadata dict, in one Python call. */
export function resolveAll(mds: Record<string, unknown>[]): Record<string, unknown>[] {
  return py('import json,sys\nfrom emgmirror.ctapp.xray_regions import resolve\nprint(json.dumps([resolve(m) for m in json.load(sys.stdin)]))', mds)
}

/** Server `bones(region, side, include_dimmed=False)` for each (region, side) pair: the expected accented structures. */
export function serverBones(pairs: [string, string | null][]): string[][] {
  return py(
    'import json,sys\nfrom emgmirror.ctapp.xray_regions import bones\nprint(json.dumps([sorted(bones(r, s, include_dimmed=False)) for r, s in json.load(sys.stdin)]))',
    pairs,
  )
}

export const sha256 = (b: Buffer | Uint8Array) => crypto.createHash('sha256').update(b).digest('hex')

function crc32(buf: Buffer): number {
  let c = ~0
  for (const b of buf) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

/**
 * An RGB PNG: a grey gradient (bone-like bar in the middle) with a pure red block near the image's LEFT edge, which
 * stands in for an "R" lead marker in radiographic display (patient's right on the image's left).
 */
export function syntheticPng(w = 300, h = 400): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // RGB
  const row = w * 3 + 1
  const raw = Buffer.alloc(row * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * row + 1 + x * 3
      const marker = x < w * 0.22 && y > h * 0.08 && y < h * 0.3
      const g = Math.abs(x - w / 2) < w / 7 ? 220 : 40 + Math.round((60 * y) / h)
      raw[i] = marker ? 255 : g
      raw[i + 1] = marker ? 0 : g
      raw[i + 2] = marker ? 0 : g
    }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

export const PNG = syntheticPng()

export interface Fixture {
  /** whitelisted header values (DICOM) or {} for a PNG / JPEG */
  md: Record<string, unknown>
  notices?: string[]
  is_photo?: boolean
  modality?: string
  spacing?: [number, number] | null
}

export interface Stub {
  posts: Record<string, unknown>[]
  history: Record<string, unknown>[]
  glbRequests: number
  vocabRequests: number
  manifest: Record<string, unknown>
}

/** Result manifest of an X-ray job in the shape the server writes (ANN-65 + the ANN-67 additions). */
export function manifestFor(f: Fixture, resolved: Record<string, unknown>) {
  const { md } = f
  return {
    version: 1,
    kind: 'xray_2d',
    modality: f.modality ?? (f.is_photo ? 'XR' : 'DX'),
    image: 'xray.png',
    dimensions: { rows: 400, columns: 300 },
    pixel_spacing_mm: f.spacing === undefined ? [0.2, 0.2] : f.spacing,
    pixel_spacing_source: f.spacing === null ? null : 'PixelSpacing',
    xray: {
      modality: 'DX',
      BodyPartExamined: md.BodyPartExamined ?? null,
      ViewPosition: md.ViewPosition ?? null,
      ImageLaterality: md.ImageLaterality ?? null,
      Laterality: md.Laterality ?? null,
      ...(md.PatientOrientation ? { PatientOrientation: md.PatientOrientation } : {}),
      rows: 400,
      columns: 300,
      resolved,
      notices: f.notices ?? (md.PatientOrientation ? [] : ['orientation_missing']),
      image: { file: 'xray.png', width: 300, height: 400 },
      is_photo: !!f.is_photo,
    },
    reference_anatomy: { patient_specific_3d: false, note: "A single X-ray is a 2D image. Any 3D body shown with it is reference anatomy from a public dataset, not the patient's own anatomy." },
    structures: [],
    volumes: {},
    warnings: [],
    processing: { segmentation: 'skipped', meshing: 'skipped' },
    study: { study_date: null, series_description: 'Uploaded X-ray', study_hash: JOB.slice(0, 12) },
  }
}

const needsSide = (region: unknown) => VOCAB.regions.find((r) => r.id === region)?.laterality === 'required'

const VIEWS = ['AP', 'PA', 'LAT', 'OBL', 'OTHER']

/**
 * Stub the job API, the result folder, the vocabulary and the confirm endpoint (server contract of ANN-67), then open
 * the result. The confirm stub answers like `xray_confirm.confirm()`: 400 when a paired region has no side or a
 * midline region has one; otherwise `{job, xray_confirmed}` with `by: "file_confirmed"` only when region, view and side
 * all equal what the resolver read from the file.
 */
export async function openXray(page: Page, f: Fixture, resolved?: Record<string, unknown>, opts: { vocabFailures?: number } = {}): Promise<Stub> {
  const res = resolved ?? resolveAll([f.md])[0]
  const stub: Stub = { posts: [], history: [], glbRequests: 0, vocabRequests: 0, manifest: manifestFor(f, res) }
  page.on('request', (r) => {
    if (r.url().endsWith('combined_web.glb')) stub.glbRequests++
  })
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'done', step: 'done' } }))
  await page.route('**/api/xray/regions', (r) => (++stub.vocabRequests <= (opts.vocabFailures ?? 0) ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ json: VOCABULARY })))
  await page.route(`**/api/jobs/${JOB}/xray/confirm`, (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>
    stub.posts.push(body)
    if (needsSide(body.region) ? !['L', 'R', 'B'].includes(body.side as string) : body.side != null)
      return r.fulfill({ status: 400, json: { detail: 'Invalid side for this body area.' } })
    const fromFile = res.region != null && VIEWS.includes(res.view as string) && body.region === res.region && body.view === res.view && (body.side ?? null) === (res.side ?? null)
    const confirmed = { ...body, by: fromFile ? 'file_confirmed' : 'user', at: new Date(Date.UTC(2026, 11, 6, 10, stub.history.length)).toISOString().replace('.000Z', 'Z') }
    stub.history.push(confirmed)
    return r.fulfill({ json: { job: JOB, xray_confirmed: confirmed } })
  })
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'manifest.json') return r.fulfill({ json: stub.manifest })
    if (name === 'xray.png') return r.fulfill({ body: PNG, contentType: 'image/png' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  if (!opts.vocabFailures) await expect(page.getByTestId('xray-confirm-form')).toBeVisible()
  return stub
}

/** Fill the confirm form (region, view, side) and press Confirm; waits for the skeleton to load. */
export async function confirmForm(page: Page, v: { region?: string; view?: string; side?: string | null }) {
  if (v.region) await page.getByTestId('xray-region').selectOption(v.region)
  if (v.view) await page.getByTestId('xray-view').selectOption(v.view)
  if (v.side) await page.getByTestId('xray-side').getByRole('radio', { name: new RegExp(`^${{ L: 'Left', R: 'Right', B: 'Both' }[v.side]}`) }).check()
  await page.getByTestId('xray-confirm').click()
  await waitSkeleton(page)
}

export async function waitSkeleton(page: Page) {
  await expect(page.getByTestId('xray-viewer')).toBeVisible()
  await page.waitForFunction(() => (window as unknown as { __xray?: { ready: boolean } }).__xray?.ready === true, null, { timeout: 90_000 })
}

/** Evaluate one of the `window.__xray` test hooks. */
export function hook<T>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([n, a]) => {
    const h = (window as unknown as { __xray: Record<string, unknown> }).__xray
    const v = h[n as string]
    return (typeof v === 'function' ? (v as (...x: unknown[]) => unknown)(...(a as unknown[])) : v) as never
  }, [name, args] as const)
}

/** B5 guardrail from geometry: the sides (L / R) of the accented bones; patient left is +X of the sacrum. */
export async function accentedSides(page: Page): Promise<string[]> {
  const ids = await hook<string[]>(page, 'accented')
  const mid = (await hook<number[]>(page, 'centreOf', 'sacrum'))[0]
  const out = new Set<string>()
  for (const id of ids) {
    const c = await hook<number[]>(page, 'centreOf', id)
    if (Math.abs(c[0] - mid) > 0.03) out.add(c[0] > mid ? 'L' : 'R')
  }
  return [...out].sort()
}

export async function setMode(page: Page, mode: 'On body' | 'Side by side' | 'X-ray only') {
  await page.getByRole('radio', { name: mode }).check({ force: true })
}

/** Change region / view / side after viewing, with the viewer's own form. */
export async function changeTo(page: Page, region: string, side: string | null, view?: string) {
  const box = page.getByTestId('xray-change')
  if (!(await box.evaluate((d) => (d as HTMLDetailsElement).open))) await box.locator('summary').click()
  await page.getByTestId('xray-change-region').selectOption(region)
  if (view) await page.getByTestId('xray-change-view').selectOption(view)
  if (side) await box.getByRole('radio', { name: { L: 'Left', R: 'Right', B: 'Both' }[side] }).check()
  const apply = page.getByTestId('xray-change-apply')
  if (await apply.isEnabled()) await apply.click()
}

export async function shot(page: Page, name: string) {
  fs.mkdirSync(path.dirname(path.join(SHOTS, name)), { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, name) })
}

export async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ path: path.join(import.meta.dirname, '..', 'node_modules', 'axe-core', 'axe.min.js') })
  return page.evaluate(async () => {
    const r = await (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }> } }).axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    })
    return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
  })
}
