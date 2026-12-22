import { expect, test, type Page } from '@playwright/test'
import { acceptNotice } from './helpers'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// ANN-74: what a doctor does, end to end, with no stubs. A synthetic CT DICOM series (scripts/make_synthetic_dicom.py,
// no patient data) is uploaded through the upload page to the REAL FastAPI server (emgmirror.ctapp.server, its own
// temporary CTAPP_DATA), intake publishes the preview, and the viewer opens it: 3D volume, the slice views, a Point
// click in the axial view, the linked LPS readout and the HU at the clicked bone voxel.
//
// Segmentation is made unavailable (tests/e2e_upload/no_segmentation, first on the server's PYTHONPATH) on every
// machine, as in CI where TotalSegmentator is not installed: the job must then fail with a classified error
// (ANN-29 model_unavailable), never a generic one, while the volume and slices stay usable.
//
// Needs Python with the package's dependencies (pip install -e .). CTAPP_PYTHON picks the interpreter.

const VIEWER = path.join(import.meta.dirname, '..')
const REPO = path.join(VIEWER, '..', '..')
const PYTHON = process.env.CTAPP_PYTHON || 'python3'
const NO_SEG = path.join(import.meta.dirname, 'e2e_upload', 'no_segmentation')
const SHOT = path.join(VIEWER, 'test-results', 'ANN-74_e2e_upload_crosshair.png')

type Vec3 = [number, number, number]
interface Landmark { lps_mm: Vec3; ijk: Vec3; tissue: string; hu: number }
interface Synthetic {
  dimensions_xyz: Vec3
  spacing_mm_xyz: Vec3
  origin_mm: Vec3
  direction: number[]
  middle_slice: number
  landmarks: Record<string, Landmark>
  zip: string
  zip_bytes: number
}

let tmp = ''
let server: ChildProcess | null = null
let serverLog = ''
let base = ''
let syn: Synthetic
let huExpected: Record<string, [number, number]>

function py(args: string[], env: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync(PYTHON, args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.join(REPO, 'src'), ...env } })
  if (r.status !== 0) throw new Error(`${PYTHON} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.error}`)
  return r.stdout
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

test.describe.configure({ mode: 'serial' })
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-e2e-'))
  syn = JSON.parse(py(['scripts/make_synthetic_dicom.py', path.join(tmp, 'synthetic_ct.zip'), '--json']))
  huExpected = JSON.parse(py(['-c', 'import json; from emgmirror.ct.validate import HU_EXPECTED; print(json.dumps(HU_EXPECTED))']))
  expect(syn.zip_bytes).toBeLessThanOrEqual(2 * 1024 * 1024)

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(PYTHON, ['-m', 'uvicorn', 'emgmirror.ctapp.server:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: REPO,
    env: {
      ...process.env,
      PYTHONPATH: [NO_SEG, path.join(REPO, 'src')].join(path.delimiter),
      CTAPP_DATA: path.join(tmp, 'data'),
      CTAPP_WEB: path.join(VIEWER, 'dist'),
      // ANN-30: no authenticating proxy here; development mode (a fixed local user, localhost only)
      CTAPP_DEV: '1',
      PYTHONUNBUFFERED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const keep = (b: Buffer) => (serverLog = (serverLog + b.toString()).slice(-20_000))
  server.stdout!.on('data', keep)
  server.stderr!.on('data', keep)
  const t0 = Date.now()
  for (;;) {
    if (server.exitCode !== null) throw new Error(`upload server exited (${server.exitCode}):\n${serverLog}`)
    try {
      if ((await fetch(`${base}/api/health`)).ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > 60_000) throw new Error(`upload server did not start:\n${serverLog}`)
    await new Promise((r) => setTimeout(r, 250))
  }
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const link = (page: Page) =>
  page.evaluate(() => (window as unknown as { __ctvLink: { enabled: boolean; lps: Vec3 | null; source: string | null; voxel: { ijk: Vec3; inside: boolean } | null } }).__ctvLink)
const sliceCrosshair = (page: Page) => page.evaluate(() => (window as unknown as { __ctvSliceCrosshair?: () => Vec3 }).__ctvSliceCrosshair?.() ?? null)

/**
 * Spread of grey levels in what is on screen over an element (a Playwright screenshot of it, decoded in the page;
 * WebGL canvases do not keep their drawing buffer to read back). > 0 means something was drawn.
 */
async function drawnSpread(page: Page, selector: string): Promise<number> {
  const png = (await page.locator(selector).screenshot()).toString('base64')
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
    const o = document.createElement('canvas')
    o.width = img.width
    o.height = img.height
    const g = o.getContext('2d')!
    g.drawImage(img, 0, 0)
    const d = g.getImageData(0, 0, o.width, o.height).data
    let lo = 255, hi = 0
    for (let i = 0; i < d.length; i += 4 * 7) {
      const v = (d[i] + d[i + 1] + d[i + 2]) / 3
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    return hi - lo
  }, png)
}

/** Fraction of on-screen pixels over an element that are neutral grey within [lo, hi] (a CT tissue band). */
async function greyFraction(page: Page, selector: string, lo: number, hi: number): Promise<number> {
  const png = (await page.locator(selector).screenshot()).toString('base64')
  return page.evaluate(async ([b64, lo, hi]) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
    const o = document.createElement('canvas')
    o.width = img.width
    o.height = img.height
    const g = o.getContext('2d')!
    g.drawImage(img, 0, 0)
    const d = g.getImageData(0, 0, o.width, o.height).data
    let hit = 0
    for (let i = 0; i < d.length; i += 4) {
      const v = (d[i] + d[i + 1] + d[i + 2]) / 3
      if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) <= 12 && v >= (lo as number) && v <= (hi as number)) hit++
    }
    return hit / (d.length / 4)
  }, [png, lo, hi] as const)
}

/** HU of voxel ijk in a gzipped NIfTI-1 (int16 or float32 with scl_slope/inter) as written by SimpleITK. */
function niftiValue(gz: Buffer, ijk: Vec3): number {
  const b = zlib.gunzipSync(gz)
  expect(b.readInt32LE(0)).toBe(348)
  const dim = [1, 2, 3].map((a) => b.readInt16LE(40 + a * 2))
  const datatype = b.readInt16LE(70)
  const voxOffset = b.readFloatLE(108)
  const slope = b.readFloatLE(112) || 1
  const inter = b.readFloatLE(116) || 0
  const idx = ijk[0] + dim[0] * (ijk[1] + dim[1] * ijk[2])
  const raw = datatype === 4 ? b.readInt16LE(voxOffset + 2 * idx) : datatype === 16 ? b.readFloatLE(voxOffset + 4 * idx) : NaN
  return raw * slope + inter
}

test('upload a DICOM ZIP to the real server, open the preview, Point-click a bone in the axial view', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const t0 = Date.now()

  // ---- upload page: consent, CT, choose the ZIP (one series: no series picker)
  // ANN-82: a signed-in user lands on My cases (empty on this fresh server); New upload opens the upload page
  await page.goto(`${base}/`)
  await expect(page.getByTestId('cases-empty')).toBeVisible()
  await page.getByRole('button', { name: 'New upload' }).click()
  await expect(page.getByRole('heading', { name: 'Upload a CT scan. Get a 3D model.' })).toBeVisible()
  await acceptNotice(page)
  await page.getByRole('radio', { name: 'CT' }).check()
  await page.locator('input[type="file"][accept*=".zip"]').setInputFiles(syn.zip)
  await expect(page.getByTestId('series-picker')).toHaveCount(0)

  // ---- intake publishes the preview; the upload page opens the viewer on the job
  await page.waitForURL(/[?&]result=.*[?&]job=[0-9a-f]{24}/, { timeout: 90_000 })
  const job = new URL(page.url()).searchParams.get('job')!
  const status = await (await fetch(`${base}/api/jobs/${job}`)).json()
  expect(status.preview?.ready).toBe(true)
  const preview = await (await fetch(`${base}/results/${job}/preview.json`)).json()
  expect(preview.stage).toBe('preview')
  expect(preview.modality).toBe('CT')
  expect(preview.grid.dimensions_xyz).toEqual(syn.dimensions_xyz)
  expect(preview.grid.origin_mm).toEqual(syn.origin_mm)
  const previewSeconds = (Date.now() - t0) / 1000

  // ---- 3D volume
  await page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  const volumeCanvas = page.getByTestId('volume-canvas').locator('canvas')
  await expect(volumeCanvas).toBeVisible()
  await expect.poll(() => drawnSpread(page, '[data-testid="volume-canvas"] canvas')).toBeGreaterThan(20)

  // ---- CT slices: the three planes together ("All three"), then each plane on its own
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await expect(page.getByText('Loading CT slices…')).toBeHidden({ timeout: 60_000 })
  await expect.poll(() => sliceCrosshair(page)).not.toBeNull()
  const views = page.locator('.slice-view')
  await expect(views.getByRole('button', { name: 'All three' })).toHaveAttribute('aria-pressed', 'true')
  const sliceSel = '[data-testid="slice-canvas"] canvas'
  // the CT itself is drawn: in the soft-tissue window muscle (50 HU) is mid grey, cortical bone (1000 HU) white
  const drawsCt = async () => {
    await expect.poll(() => greyFraction(page, sliceSel, 100, 170)).toBeGreaterThan(0.1)
    await expect.poll(() => greyFraction(page, sliceSel, 235, 255)).toBeGreaterThan(0.005)
  }
  await drawsCt()
  for (const plane of ['Coronal', 'Sagittal', 'Axial']) {
    await views.getByRole('button', { name: plane, exact: true }).click()
    await expect(views.getByRole('button', { name: plane, exact: true })).toHaveAttribute('aria-pressed', 'true')
    await drawsCt()
  }  // the link uses the intake grid (no oblique warning) and starts with no point
  expect((await link(page)).enabled).toBe(true)
  await expect(views.getByTestId('link-readout')).toContainText('Click the 3D model or the slices')

  // ---- Point mode: click the centre of the left bone rod in the axial view.
  // NiiVue fits the slice's field of view (voxel edges, RAS mm) into the canvas, centred, anterior up, radiological
  // (patient left on screen right), so screen x grows with LPS x and screen y with LPS y.
  await views.getByRole('button', { name: 'Point' }).click()
  const canvas = page.getByTestId('slice-canvas').locator('canvas')
  const box = (await canvas.boundingBox())!
  const sp = syn.spacing_mm_xyz, o = syn.origin_mm, n = syn.dimensions_xyz
  const fovX = n[0] * sp[0], fovY = n[1] * sp[1]
  const scale = Math.min(box.width / fovX, box.height / fovY)
  const target = syn.landmarks.bone_left_rod
  const x0 = o[0] - sp[0] / 2, y0 = o[1] - sp[1] / 2
  const click = {
    x: box.width / 2 + (target.lps_mm[0] - (x0 + fovX / 2)) * scale,
    y: box.height / 2 + (target.lps_mm[1] - (y0 + fovY / 2)) * scale,
  }
  const before = (await sliceCrosshair(page))!
  await canvas.click({ position: click })
  await expect.poll(async () => (await link(page)).source).toBe('slices')
  const l = await link(page)
  const lps = l.lps!

  // readout: LPS mm within one voxel of the expected point; z stays on the slice shown (the middle slice)
  const text = (await views.getByTestId('link-lps').textContent())!
  const shown = text.split(',').map((v) => Number(v.trim())) as Vec3
  const expected: Vec3 = [target.lps_mm[0], target.lps_mm[1], before[2]]
  for (let a = 0; a < 3; a++) {
    expect(Math.abs(shown[a] - lps[a])).toBeLessThanOrEqual(0.05 + 1e-9) // printed to 1 decimal
    expect(Math.abs(lps[a] - expected[a]), `LPS axis ${a}: ${lps} vs ${expected}`).toBeLessThanOrEqual(sp[a])
  }
  expect(Math.abs(before[2] - target.lps_mm[2])).toBeLessThanOrEqual(sp[2])
  // the voxel shown is within one voxel of the landmark's
  const voxelText = (await views.getByTestId('link-voxel').textContent())!
  const ijk = voxelText.split(',').map((v) => Number(v.trim())) as Vec3
  expect(l.voxel).toEqual({ ijk, inside: true })
  for (let a = 0; a < 3; a++) expect(Math.abs(ijk[a] - target.ijk[a])).toBeLessThanOrEqual(1)

  // ---- HU at the clicked voxel, read from the very volume the slice view shows (result/ct.nii.gz)
  const ct = Buffer.from(await (await fetch(`${base}/results/${job}/ct.nii.gz`)).arrayBuffer())
  const hu = niftiValue(ct, ijk)
  const [lo, hi] = huExpected.cortical
  expect(hu, `HU at voxel ${ijk}`).toBeGreaterThanOrEqual(lo)
  expect(hu).toBeLessThanOrEqual(hi)
  // and the mirrored point (patient right) is soft tissue: left/right is not swapped
  const mirror = niftiValue(ct, [Math.round((-target.lps_mm[0] - o[0]) / sp[0]), ijk[1], ijk[2]] as Vec3)
  expect(mirror).toBeLessThan(lo)

  await page.waitForTimeout(500) // let the crosshair frame settle for the screenshot
  fs.mkdirSync(path.dirname(SHOT), { recursive: true })
  await page.screenshot({ path: SHOT })

  // ---- segmentation is unavailable here: a classified failure (ANN-29), not a generic one; slices stay usable
  await expect
    .poll(async () => (await (await fetch(`${base}/api/jobs/${job}`)).json()).state, { timeout: 60_000 })
    .toBe('failed')
  const failed = await (await fetch(`${base}/api/jobs/${job}`)).json()
  expect(failed.error_class).toBe('model_unavailable')
  expect(failed.retryable).toBe(true)
  await page.getByRole('tab', { name: '3D model' }).click()
  const pending = page.getByTestId('model-pending')
  await expect(pending.getByTestId('job-failed')).toHaveAttribute('data-error-class', 'model_unavailable', { timeout: 30_000 })
  await expect(pending).toContainText('This is not a problem with your scan.')
  await expect(pending).not.toContainText('went wrong on our side')
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await expect(canvas).toBeVisible()
  expect(dist(((await sliceCrosshair(page))!), lps)).toBeLessThan(0.01)

  expect(errors).toEqual([])

  // ---- ANN-30: delete the upload from the viewer; afterwards nothing of it is served or stored
  await page.getByTestId('delete-upload').click()
  const dialog = page.getByTestId('delete-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('delete-name')).toContainText('synthetic_ct.zip')
  await expect(dialog).toContainText('This cannot be undone.')
  await dialog.getByRole('button', { name: 'Delete permanently' }).click()
  await expect(page.getByTestId('deleted-notice')).toContainText('Deleted on')
  for (const u of [`/api/jobs/${job}`, `/results/${job}/preview.json`, `/results/${job}/ct.nii.gz`]) expect((await fetch(`${base}${u}`)).status, u).toBe(404)
  expect(fs.readdirSync(path.join(tmp, 'data', 'jobs'))).toEqual([])
  test.info().annotations.push({ type: 'timing', description: `preview open ${previewSeconds.toFixed(1)} s, total ${((Date.now() - t0) / 1000).toFixed(1)} s` })
  console.log(`[e2e_upload] job ${job}: preview open in ${previewSeconds.toFixed(1)} s; click LPS ${lps.map((v) => v.toFixed(1))} (expected ${expected}); HU ${hu}; screenshot ${SHOT}`)
})

const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
