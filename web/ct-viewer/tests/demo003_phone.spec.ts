import { devices, expect, test, type CDPSession, type Page } from '@playwright/test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { XRAY_COPY } from '../src/ui/copy'
import { NOTICE_VERSION } from '../src/upload/noticeCopy'
import { XRAY_ACCEPT, XRAY_ENTRY } from '../src/upload/xrayEntry'
import { noHorizontalScroll } from './helpers'
import { accentedSides, hook, serverBones, waitSkeleton } from './xray_helpers'

// Demo 003 (Linear ANN-33), the product-approved phone flow, end to end with no stubs:
//
//   open the demo link -> notice (ANN-77 consent + 18+) -> Upload X-ray -> pick a PHONE PHOTO of a printed film ->
//   cover printed names or "Nothing to hide" (ANN-78) -> upload -> confirm form (nothing pre-filled for a photo, no
//   default side) -> Confirm -> reference skeleton, camera on the area, its bones highlighted, the photo as a plane on
//   the body, badge "Reference anatomy, not your bones." -> rotate / zoom by touch -> On body / Side by side /
//   X-ray only -> Delete.
//
// Emulates a mid-range Android phone (Playwright's Pixel 7: 412 x 839 CSS px, DPR 2.625, touch, Android Chrome UA)
// on a throttled connection like a phone on a Cloudflare quick tunnel, against the REAL server run the way the
// runbook runs it (`python -m emgmirror.ctapp.server`, CTAPP_DEV=1 + CTAPP_DEV_TUNNEL=1, port 4431, its own
// temporary CTAPP_DATA). Every request carries the headers cloudflared adds (CF-Connecting-IP, X-Forwarded-For...).
//
// Inputs: the registry's public X-ray cases (scripts/fetch_test_data.py: FracAtlas knee + hand, CC BY 4.0; Wikimedia
// chest, CC0), turned into "photo of a film" JPEGs at test time by tests/demo003_photos.py (perspective, glare, blur,
// paper border, EXIF with GPS, 4000 x 3000, cropped edge, EXIF-rotated pixels). Nothing derived is kept: the photos
// live in a temporary folder. DEMO003_SOURCES=<dir> reuses an earlier fetch; without network a synthetic picture
// stands in (the results table says which).
//
// PASS for each run: every step works first try, the 3D view is on screen < 120 s after opening the link, and the
// highlighted side is the side chosen (never the other). Screenshots per step: test-results/demo003/.

const { defaultBrowserType: _browser, ...PHONE } = devices['Pixel 7']
void _browser
const VIEWER = path.join(import.meta.dirname, '..')
const REPO = path.join(VIEWER, '..', '..')
const PYTHON = process.env.CTAPP_PYTHON || 'python3'
const PORT = Number(process.env.DEMO003_PORT || 4431)
const BASE = `http://127.0.0.1:${PORT}`
const SHOTS = path.join(VIEWER, 'test-results', 'demo003')
const LIMIT_MS = 120_000
// what cloudflared adds to every request it relays to http://localhost:PORT (the browser cannot replace Host)
const TUNNEL_HEADERS = { 'CF-Connecting-IP': '203.0.113.7', 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https', 'CF-Ray': '8f0c0ffee0000000-BOM', 'CF-IPCountry': 'IN' }
// a phone on mobile data behind a tunnel: 150 ms extra latency, 8 Mbit/s down, 2 Mbit/s up
const NETWORK = { offline: false, latency: 150, downloadThroughput: (8e6 / 8) | 0, uploadThroughput: (2e6 / 8) | 0 }

interface Photo {
  case: string
  variant: string
  file: string
  upright: string
  width: number
  height: number
  orientation: number
  bytes: number
  source: string
}

interface Run {
  case: 'knee' | 'hand' | 'chest'
  variant: string
  region: string
  view: 'AP' | 'PA'
  side: 'L' | 'R' | null
  /** how the printed name is handled on the cover step */
  cover: 'add-box' | 'draw-box' | 'nothing'
}

// The demo cases: a knee (Left), a hand (Right), a chest (no side), each as three phone photos.
const RUNS: Run[] = [
  { case: 'knee', variant: 'phone', region: 'knee', view: 'AP', side: 'L', cover: 'add-box' },
  { case: 'knee', variant: 'exif_rot6', region: 'knee', view: 'AP', side: 'L', cover: 'nothing' },
  { case: 'knee', variant: 'cropped', region: 'knee', view: 'AP', side: 'L', cover: 'draw-box' },
  { case: 'hand', variant: 'phone', region: 'hand', view: 'PA', side: 'R', cover: 'draw-box' },
  { case: 'hand', variant: 'huge_4000x3000', region: 'hand', view: 'PA', side: 'R', cover: 'nothing' },
  { case: 'hand', variant: 'glare_blur', region: 'hand', view: 'PA', side: 'R', cover: 'add-box' },
  { case: 'chest', variant: 'phone', region: 'chest', view: 'PA', side: null, cover: 'add-box' },
  { case: 'chest', variant: 'exif_rot8', region: 'chest', view: 'PA', side: null, cover: 'nothing' },
  { case: 'chest', variant: 'border_tilt', region: 'chest', view: 'PA', side: null, cover: 'draw-box' },
]
const SIDE_NAME = { L: 'Left', R: 'Right', B: 'Both' } as const

let tmp = ''
let data = ''
let server: ChildProcess | null = null
let serverLog = ''
let photos: Photo[] = []
const results: Record<string, unknown>[] = []

function py(args: string[], opts: { allowFail?: boolean } = {}): string {
  const r = spawnSync(PYTHON, args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.join(REPO, 'src') }, timeout: 300_000 })
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${PYTHON} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.error}`)
  return r.status === 0 ? r.stdout : ''
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

test.describe.configure({ mode: 'serial' })
test.use({ ...PHONE, serviceWorkers: 'allow', extraHTTPHeaders: TUNNEL_HEADERS })

test.beforeAll(async () => {
  test.setTimeout(600_000)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-demo003-'))
  data = path.join(tmp, 'data')
  fs.rmSync(SHOTS, { recursive: true, force: true })
  fs.mkdirSync(SHOTS, { recursive: true })
  // the public cases (checksums verified by the fetch script); a failed download falls back to a synthetic picture
  let sources = process.env.DEMO003_SOURCES || ''
  if (!sources) {
    sources = path.join(tmp, 'sources')
    for (const id of ['xr-knee-fracatlas-img0000068', 'xr-hand-fracatlas-img0000035', 'xr-chest-commons-normal-pa'])
      py(['scripts/fetch_test_data.py', id, path.join(sources, id)], { allowFail: true })
  }
  photos = JSON.parse(py([path.join(VIEWER, 'tests', 'demo003_photos.py'), path.join(tmp, 'photos'), sources])) as Photo[]

  if (!(await portFree(PORT))) throw new Error(`port ${PORT} is in use: stop whatever runs there (Demo 003 runs its own server on it)`)
  server = spawn(PYTHON, ['-m', 'emgmirror.ctapp.server'], {
    cwd: REPO,
    env: {
      ...process.env,
      PYTHONPATH: path.join(REPO, 'src'),
      CTAPP_DATA: data,
      CTAPP_WEB: path.join(VIEWER, 'dist'),
      CTAPP_DEV: '1', // ANN-30 development mode: the fixed local user, localhost only
      CTAPP_DEV_TUNNEL: '1', // ... and requests relayed by the tunnel (runbook)
      HOST: '127.0.0.1',
      PORT: String(PORT),
      PYTHONUNBUFFERED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const keep = (b: Buffer) => (serverLog = (serverLog + b.toString()).slice(-40_000))
  server.stdout!.on('data', keep)
  server.stderr!.on('data', keep)
  const t0 = Date.now()
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited (${server.exitCode}):\n${serverLog}`)
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > 60_000) throw new Error(`server did not start:\n${serverLog}`)
    await new Promise((r) => setTimeout(r, 250))
  }
  expect(serverLog).toContain('NO sign-in') // the loud CTAPP_DEV_TUNNEL warning
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  if (results.length) {
    fs.writeFileSync(path.join(SHOTS, 'results.json'), JSON.stringify(results, null, 2))
    const rows = results.map((r) => `| ${r.case} | ${r.variant} | ${r.source} | ${r.steps} | ${r.seconds_to_3d} | ${r.side_expected ?? '-'} | ${r.side_shown} | ${r.pass ? 'PASS' : 'FAIL'} |`)
    fs.writeFileSync(
      path.join(SHOTS, 'results.md'),
      ['| case | variant | source | steps passed | time to 3D (s) | side chosen | side highlighted | result |', '|---|---|---|---|---|---|---|---|', ...rows, ''].join('\n'),
    )
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true }) // the derived photos and the uploads go with it
})

/** One finger: a drag from `a` to `b` in CSS px of the page (CDP touch events, as Android Chrome sends them). */
async function touchDrag(cdp: CDPSession, a: { x: number; y: number }, b: { x: number; y: number }, steps = 10) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y, id: 1 }] })
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, id: 1 }] })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

/** Two fingers moving apart around `c` (zoom in). */
async function pinchOut(cdp: CDPSession, c: { x: number; y: number }, from: number, to: number, steps = 10) {
  const pts = (d: number) => [
    { x: c.x - d, y: c.y, id: 1 },
    { x: c.x + d, y: c.y, id: 2 },
  ]
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(from) })
  for (let i = 1; i <= steps; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts(from + ((to - from) * i) / steps) })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/** Brightest pixel of the server's display image inside a box given in the chosen photo's pixels (1 px margin). */
function coveredMax(job: string, box: [number, number, number, number], photoWidth: number): number {
  const code = `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert('L')
x, y, w, h, pw = (float(v) for v in sys.argv[2:7])
s = im.width / pw
crop = im.crop((int(x * s) + 1, int(y * s) + 1, int((x + w) * s) - 1, int((y + h) * s) - 1))
import numpy as np
print(int(np.asarray(crop).max()))`
  return Number(py(['-c', code, path.join(data, 'jobs', job, 'result', 'xray.png'), ...box.map(String), String(photoWidth)]).trim())
}

/** Correlation of the server's display image with the upright picture, the right way up and turned (orientation). */
function orientationScores(job: string, upright: string): Record<string, number> {
  const code = `
import json, sys
import numpy as np
from PIL import Image
shown = Image.open(sys.argv[1]).convert('L')
ref = Image.open(sys.argv[2]).convert('L')
out = {}
for name, im in (('upright', ref), ('rot90', ref.transpose(Image.Transpose.ROTATE_90)), ('rot180', ref.transpose(Image.Transpose.ROTATE_180)), ('rot270', ref.transpose(Image.Transpose.ROTATE_270))):
    a = np.asarray(shown.resize((64, 64)), float).ravel(); b = np.asarray(im.resize((64, 64)), float).ravel()
    out[name] = float(np.corrcoef(a, b)[0, 1])
print(json.dumps(out))`
  return JSON.parse(py(['-c', code, path.join(data, 'jobs', job, 'result', 'xray.png'), upright]))
}

for (const run of RUNS) {
  test(`Demo 003 on a phone: ${run.case} (${run.side ? SIDE_NAME[run.side] : 'no side'}), ${run.variant} photo`, async ({ page, context }) => {
    test.setTimeout(240_000)
    const photo = photos.find((p) => p.case === run.case && p.variant === run.variant)!
    expect(photo, 'fixture made').toBeTruthy()
    const dir = path.join(SHOTS, `${run.case}_${run.variant}`)
    fs.mkdirSync(dir, { recursive: true })
    let n = 0
    const shot = async (name: string) => page.screenshot({ path: path.join(dir, `${String(++n).padStart(2, '0')}_${name}.png`) })
    const steps: string[] = []
    const step = (s: string) => {
      steps.push(s)
      row.steps = `${steps.length}/11`
    }
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text()}`))
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', NETWORK)
    const row: Record<string, unknown> = { case: run.case, variant: run.variant, source: photo.source, photo_px: `${photo.width}x${photo.height}`, exif_orientation: photo.orientation, photo_bytes: photo.bytes, side_expected: run.side ?? null }
    results.push(row)

    // 1. open the demo link
    const started = new Date()
    row.started_at = started.toISOString()
    const t0 = Date.now()
    await page.goto(`${BASE}/?upload=1`) // "/" is the signed-in user's case list (ANN-82)
    await expect(page.getByTestId('consent-gate')).toBeVisible()
    await expect(page.getByTestId('xray-hint')).toContainText('Upload X-ray') // the X-ray path is named before the notice
    await noHorizontalScroll(page)
    await shot('home_notice')
    step('open link')

    // 2. the notice: consent + 18+ (ANN-77), by tapping
    await page.getByRole('checkbox', { name: /I have read this notice/ }).tap()
    await page.getByRole('checkbox', { name: /I am 18 or older/ }).tap()
    await page.getByRole('button', { name: 'Continue to upload' }).tap()
    const entry = page.getByRole('button', { name: XRAY_ENTRY.button })
    await expect(entry).toBeInViewport() // no hunting for it: the X-ray path is the first thing on screen
    const choices = await page.evaluate(() => ({
      xray: document.querySelector('[data-testid=xray-entry]')!.getBoundingClientRect().top,
      ct: document.querySelector('.drop')!.getBoundingClientRect().top,
    }))
    expect(choices.xray).toBeLessThan(choices.ct) // on a phone the X-ray entry comes before the CT / MRI one
    const tapBox = await entry.boundingBox()
    expect(tapBox!.height).toBeGreaterThanOrEqual(44)
    await expect(page.getByTestId('xray-file')).toHaveAttribute('accept', XRAY_ACCEPT) // camera + gallery on Android
    await noHorizontalScroll(page)
    await shot('upload_choices')
    step('consent')

    // 3. Upload X-ray -> the phone's picker -> the photo
    const chooser = page.waitForEvent('filechooser')
    await entry.tap()
    await (await chooser).setFiles(photo.file)
    const stage = page.getByTestId('redact-stage')
    await expect(stage).toBeVisible()
    // EXIF orientation applied: the picture is shown (and covered, and sent) the right way up
    await expect(stage).toHaveAttribute('data-width', String(photo.width))
    await expect(stage).toHaveAttribute('data-height', String(photo.height))
    await expect(page.getByTestId('xray-warning')).toBeVisible()
    await noHorizontalScroll(page)
    await shot('cover_names')
    step('choose photo')

    // 4. cover the printed name (ANN-78), or say there is nothing to hide
    const send = page.getByRole('button', { name: 'Upload this X-ray' })
    await expect(send).toBeDisabled()
    if (run.cover === 'add-box') {
      await page.getByRole('button', { name: 'Add a box' }).tap()
      await expect(page.getByTestId('redact-status')).toContainText('1 box drawn')
    } else if (run.cover === 'draw-box') {
      await stage.scrollIntoViewIfNeeded()
      const r = (await stage.boundingBox())!
      await touchDrag(cdp, { x: r.x + r.width * 0.15, y: r.y + r.height * 0.08 }, { x: r.x + r.width * 0.5, y: r.y + r.height * 0.16 })
      await expect(page.getByTestId('redact-status')).toContainText('1 box drawn')
      await expect(page.locator('.redact-box')).toHaveCount(1)
    } else {
      await page.getByRole('button', { name: 'Nothing to hide' }).tap()
    }
    await expect(send).toBeEnabled()
    await shot('covered')
    // the covered area in the chosen photo's pixels (x, y, w, h), checked on the server's copy below
    const covered = run.cover === 'nothing' ? null : ((await page.locator('.redact-box').first().getAttribute('data-box'))!.split(',').map(Number) as [number, number, number, number])
    step('cover names')

    // 5. upload (1 MB parts on the throttled link)
    const tUp = Date.now()
    await send.tap()
    await page.waitForURL(/[?&]job=[0-9a-f]{24}/, { timeout: 90_000 })
    const job = new URL(page.url()).searchParams.get('job')!
    const form = page.getByTestId('xray-confirm-form')
    await expect(form).toBeVisible({ timeout: 60_000 })
    row.upload_to_form_s = +((Date.now() - tUp) / 1000).toFixed(1)
    const sent = fs.statSync(path.join(data, 'jobs', job, 'result', 'xray.png')).size
    row.display_png_bytes = sent
    if (covered) {
      // ANN-78 after the phone-size scaling: everything under the box is black in what the server keeps
      const inside = coveredMax(job, covered, photo.width)
      expect(inside, 'brightest pixel under the box').toBe(0)
    }
    step('upload')

    // 6. the confirm form: nothing pre-filled for a photo, no default side
    await expect(page.getByTestId('xray-region')).toHaveValue('')
    await expect(page.getByTestId('xray-view')).toHaveValue('')
    await expect(page.locator('.xc-tag')).toHaveCount(0) // nothing "from the file"
    await expect(page.getByTestId('xray-side')).toHaveCount(0) // asked once a paired body area is chosen
    await expect(page.getByTestId('xray-confirm')).toBeDisabled()
    await noHorizontalScroll(page)
    await shot('confirm_form_empty')
    await page.getByTestId('xray-region').selectOption(run.region)
    await page.getByTestId('xray-view').selectOption(run.view)
    if (run.side) {
      const sides = page.getByTestId('xray-side')
      await expect(sides).toBeVisible()
      for (const s of ['Left', 'Right', 'Both']) await expect(sides.getByRole('radio', { name: new RegExp(`^${s}`) })).not.toBeChecked() // no default side
      await expect(page.getByTestId('xray-confirm')).toBeDisabled()
      const label = sides.locator('label', { hasText: new RegExp(`^${SIDE_NAME[run.side]}`) })
      expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await label.tap()
      await expect(sides.getByRole('radio', { name: new RegExp(`^${SIDE_NAME[run.side]}`) })).toBeChecked()
    } else {
      await expect(page.getByTestId('xray-side')).toHaveCount(0) // a chest has no side
    }
    await shot('confirm_form_filled')
    await page.getByTestId('xray-confirm').tap()
    step('confirm form')

    // 7. the 3D reference skeleton, the camera on the area, its bones highlighted
    await waitSkeleton(page)
    const seconds = (Date.now() - t0) / 1000
    row.seconds_to_3d = +seconds.toFixed(1)
    row.reached_3d_at = new Date().toISOString()
    await shot('skeleton_on_body')
    expect(seconds * 1000, 'link to 3D view').toBeLessThan(LIMIT_MS)
    await expect(page.getByTestId('xray-viewer')).toHaveAttribute('data-mode', 'body')
    const expected = serverBones([[run.region, run.side]])[0]
    expect(await hook<string[]>(page, 'accented')).toEqual(expected) // B5: exactly the server's bones for this side
    const shown = await accentedSides(page)
    row.side_shown = shown.join('+') || '-'
    if (run.side) expect(shown).toEqual([run.side]) // never the wrong side
    else expect(shown).toEqual(['L', 'R']) // a chest: both sides of the rib cage, no side asked
    // the camera frames the area: the highlighted bones are on screen and fill a good part of it
    const canvas = (await page.getByTestId('xray-canvas').boundingBox())!
    const rect = (await hook<{ left: number; right: number; top: number; bottom: number }>(page, 'accentRect'))!
    expect(rect.left).toBeGreaterThanOrEqual(-2)
    expect(rect.top).toBeGreaterThanOrEqual(-2)
    expect(rect.right).toBeLessThanOrEqual(canvas.width + 2)
    expect(rect.bottom).toBeLessThanOrEqual(canvas.height + 2)
    const fill = Math.max((rect.right - rect.left) / canvas.width, (rect.bottom - rect.top) / canvas.height)
    row.area_fill = +fill.toFixed(2)
    expect(fill).toBeGreaterThan(0.15) // the photo plane (with its paper and desk) is framed too
    // the 3D view is on screen as soon as it opens, under the mode switch (not below a screen of settings)
    await expect(page.getByTestId('xray-canvas')).toBeInViewport({ ratio: 0.6 })
    // the photo as a flat image on the body, and the badge
    expect(await hook<boolean>(page, 'sceneHasPlane')).toBe(true)
    await expect(page.getByTestId('xray-badge')).toHaveText(XRAY_COPY.badge)
    await expect(page.getByTestId('xray-badge')).toBeInViewport()
    await noHorizontalScroll(page)
    step('3D view')

    // 8. the image the right way up (EXIF orientation applied by the browser, then sent without EXIF)
    const scores = orientationScores(job, photo.upright)
    row.orientation_scores = scores
    expect(scores.upright).toBeGreaterThan(0.75) // a covered box lowers it a little; the point is the margin below
    for (const k of ['rot90', 'rot180', 'rot270']) expect(scores.upright).toBeGreaterThan(scores[k] + 0.05)
    const img = await fetch(`${BASE}/results/${job}/manifest.json`).then((r) => r.json())
    const { width, height } = img.xray.image
    expect(Math.abs(width / height - photo.width / photo.height)).toBeLessThan(0.01)
    step('right way up')

    // 9. rotate (one finger) and zoom (two fingers) on the 3D view
    const c3d = page.getByTestId('xray-canvas')
    await c3d.scrollIntoViewIfNeeded()
    const box = (await c3d.boundingBox())!
    const mid = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const cam0 = await hook<{ position: number[]; target: number[] }>(page, 'camera')
    await touchDrag(cdp, { x: mid.x - 80, y: mid.y }, { x: mid.x + 60, y: mid.y + 20 })
    const cam1 = await hook<{ position: number[]; target: number[] }>(page, 'camera')
    expect(dist(cam0.position, cam1.position)).toBeGreaterThan(0.01) // the camera orbited
    expect(dist(cam1.position, cam1.target)).toBeCloseTo(dist(cam0.position, cam0.target), 2) // at the same distance
    await pinchOut(cdp, mid, 40, 140)
    const cam2 = await hook<{ position: number[]; target: number[] }>(page, 'camera')
    expect(dist(cam2.position, cam2.target)).toBeLessThan(dist(cam1.position, cam1.target) * 0.9) // zoomed in
    expect(await page.evaluate(() => window.scrollX)).toBe(0)
    await shot('rotated_zoomed')
    step('rotate/zoom')

    // 10. the display toggles
    const mode = (m: string) => page.locator('.xv-seg label', { hasText: m }).tap()
    await mode(XRAY_COPY.modes.side)
    await expect(page.getByTestId('xray-viewer')).toHaveAttribute('data-mode', 'side')
    await expect(page.getByTestId('xray-image')).toBeVisible()
    expect(await hook<boolean>(page, 'sceneHasPlane')).toBe(false)
    await noHorizontalScroll(page)
    await expect(page.getByTestId('xray-image')).toBeInViewport({ ratio: 0.3 }) // both on one phone screen
    await shot('side_by_side')
    await mode(XRAY_COPY.modes.xray)
    await expect(page.getByTestId('xray-viewer')).toHaveAttribute('data-mode', 'xray')
    await expect(page.locator('.xv-3d')).toBeHidden()
    await expect(page.getByTestId('xray-image')).toBeVisible()
    const natural = await page.getByTestId('xray-image').evaluate((el) => [(el as HTMLImageElement).naturalWidth, (el as HTMLImageElement).naturalHeight])
    expect(Math.abs(natural[0] / natural[1] - photo.width / photo.height)).toBeLessThan(0.01)
    await shot('xray_only')
    await mode(XRAY_COPY.modes.body)
    await expect(page.getByTestId('xray-viewer')).toHaveAttribute('data-mode', 'body')
    await expect.poll(() => hook<boolean>(page, 'sceneHasPlane')).toBe(true)
    await expect(page.getByTestId('xray-badge')).toBeVisible()
    await shot('on_body_again')
    step('toggles')

    // 11. D-012: the upload is deleted after the demo, and that is checked on disk
    await page.getByTestId('delete-upload').first().tap()
    await page.getByTestId('delete-dialog').getByRole('button', { name: /^Delete/ }).tap()
    await expect(page.getByRole('heading', { name: /deleted/i })).toBeVisible()
    expect(fs.existsSync(path.join(data, 'jobs', job))).toBe(false)
    expect((await fetch(`${BASE}/api/jobs/${job}`)).status).toBe(404)
    await shot('deleted')
    step('delete')

    expect(errors, errors.join('\n')).toEqual([])
    row.steps = `${steps.length}/${steps.length}`
    row.pass = true
  })
}

test('Demo 003 on a phone: a refused X-ray opens on the X-ray failure page, not in the CT viewer frame', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  // a photo the server cannot read (the browser's own check is bypassed by sending it through the API directly)
  const q = new URLSearchParams({ name: 'xray.jpg', consent_at: new Date().toISOString(), notice_version: NOTICE_VERSION })
  const { job } = (await (await fetch(`${BASE}/api/jobs?${q}`, { method: 'POST', headers: TUNNEL_HEADERS })).json()) as { job: string }
  await fetch(`${BASE}/api/jobs/${job}/part?n=0`, { method: 'PUT', body: Buffer.from('not a jpeg'), headers: TUNNEL_HEADERS })
  await fetch(`${BASE}/api/jobs/${job}/start`, { method: 'POST', headers: TUNNEL_HEADERS })
  await expect.poll(async () => ((await (await fetch(`${BASE}/api/jobs/${job}`)).json()) as { state: string }).state, { timeout: 30_000 }).toBe('failed')
  await page.goto(`${BASE}/?result=${encodeURIComponent(`/results/${job}/`)}&job=${job}`)
  const frame = page.getByTestId('xray-failed')
  await expect(frame).toBeVisible()
  await expect(frame).toContainText(XRAY_COPY.failedTitle)
  await expect(page.getByTestId('job-error')).toHaveText(XRAY_COPY.e8Undecodable)
  await expect(frame.getByRole('link', { name: XRAY_COPY.uploadAnother })).toBeVisible()
  await expect(page.locator('.topbar, footer.notice, [role=tablist], canvas')).toHaveCount(0) // no CT frame
  await expect(page.getByText(/Measurements are approximate/)).toHaveCount(0)
  await noHorizontalScroll(page)
  fs.mkdirSync(path.join(SHOTS, 'refused'), { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, 'refused', '01_xray_failure_page.png') })
  // Delete works from here too (D-012)
  await page.getByTestId('delete-upload').tap()
  await page.getByTestId('delete-dialog').getByRole('button', { name: /^Delete/ }).tap()
  await expect(page.getByRole('heading', { name: /deleted/i })).toBeVisible()
  expect(fs.existsSync(path.join(data, 'jobs', job))).toBe(false)
  expect(errors).toEqual([])
})
