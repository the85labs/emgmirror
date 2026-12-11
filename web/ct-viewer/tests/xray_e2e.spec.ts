import { expect, test, type Page } from '@playwright/test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { XRAY_COPY } from '../src/ui/copy'
import { NOTICE_VERSION } from '../src/upload/noticeCopy'
import { acceptNotice } from './helpers'
import { hook, shot, waitSkeleton } from './xray_helpers'

// ANN-67 end to end, with no stubs: synthetic X-rays (generated here with the Python test helpers, fake header
// values only) go to the REAL FastAPI server (its own temporary CTAPP_DATA). The viewer reads the body areas from
// GET /api/xray/regions, the confirm goes to POST /api/jobs/{job}/xray/confirm, and intake.json on disk records it.
// The refused uploads (E5, E8, E11, P4) show the server's own message, which must equal the viewer's copy.
//
// Needs Python with the package's dependencies (pip install -e .). CTAPP_PYTHON picks the interpreter.

const VIEWER = path.join(import.meta.dirname, '..')
const REPO = path.join(VIEWER, '..', '..')
const PYTHON = process.env.CTAPP_PYTHON || 'python3'

let tmp = ''
let data = ''
let server: ChildProcess | null = null
let serverLog = ''
let base = ''

const FIXTURES = `
import io, sys, zipfile
from pathlib import Path
sys.path.insert(0, 'tests')
from PIL import Image
from test_ctapp_xray import write_xray_dicom

out = Path(sys.argv[1])
write_xray_dicom(out / 'knee_left_ap.dcm')  # KNEE, AP, ImageLaterality L, Laterality L (fake PHI tags included)
write_xray_dicom(out / 'ct_slice.dcm', 'CT')  # one CT slice sent to the X-ray flow (E5)
def png(value):
    b = io.BytesIO()
    Image.new('L', (30, 20), value).save(b, format='PNG')
    return b.getvalue()
(out / 'damaged.png').write_bytes(png(90)[:-30] + b'\\x00' * 30)  # E8
with zipfile.ZipFile(out / 'three.zip', 'w') as z:  # E11
    for k in range(3):
        z.writestr(f'x{k}.png', png(40 * k + 10))
(out / 'photo.heic').write_bytes(b'\\x00\\x00\\x00\\x18ftypheic\\x00\\x00\\x00\\x00mif1heic' + b'\\x00' * 64)  # P4
`

function py(args: string[]): string {
  const r = spawnSync(PYTHON, args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.join(REPO, 'src') } })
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
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })

test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-xray-e2e-'))
  data = path.join(tmp, 'data')
  fs.mkdirSync(path.join(tmp, 'in'))
  py(['-c', FIXTURES, path.join(tmp, 'in')])
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(PYTHON, ['-m', 'uvicorn', 'emgmirror.ctapp.server:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: REPO,
    env: {
      ...process.env,
      PYTHONPATH: path.join(REPO, 'src'),
      CTAPP_DATA: data,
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

/** Upload one file through the API the upload page uses, start it and wait until the job settles. Like the upload
 * page, it sends the ANN-77 consent record (the server would accept a job without it only in development mode). */
async function upload(file: string, name: string): Promise<{ job: string; status: Record<string, unknown> }> {
  const consent = new URLSearchParams({ name, consent_at: new Date().toISOString(), notice_version: NOTICE_VERSION })
  const created = await fetch(`${base}/api/jobs?${consent}`, { method: 'POST' })
  expect(created.ok, await created.clone().text()).toBe(true)
  const { job } = (await created.json()) as { job: string }
  expect((await fetch(`${base}/api/jobs/${job}/part?n=0`, { method: 'PUT', body: fs.readFileSync(path.join(tmp, 'in', file)) })).ok).toBe(true)
  expect((await fetch(`${base}/api/jobs/${job}/start`, { method: 'POST' })).ok).toBe(true)
  const t0 = Date.now()
  for (;;) {
    const status = (await (await fetch(`${base}/api/jobs/${job}`)).json()) as Record<string, unknown>
    if (status.state === 'done' || status.state === 'failed') return { job, status }
    if (Date.now() - t0 > 60_000) throw new Error(`job ${job} did not finish:\n${serverLog}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

const intakeOf = (job: string) => JSON.parse(fs.readFileSync(path.join(data, 'jobs', job, 'intake.json'), 'utf8'))
const open = (page: Page, job: string) => page.goto(`${base}/?result=${encodeURIComponent(`/results/${job}/`)}&job=${job}`)

/** Sides (L / R) of the accented bones from their geometry: patient left is +X of the sacrum. */
async function accentedSides(page: Page): Promise<string[]> {
  const ids = await hook<string[]>(page, 'accented')
  const mid = (await hook<number[]>(page, 'centreOf', 'sacrum'))[0]
  const out = new Set<string>()
  for (const id of ids) {
    const c = await hook<number[]>(page, 'centreOf', id)
    if (Math.abs(c[0] - mid) > 0.03) out.add(c[0] > mid ? 'L' : 'R')
  }
  return [...out].sort()
}

test('real server: DICOM knee X-ray, confirm form from the server vocabulary, confirm recorded in intake.json', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const { job, status } = await upload('knee_left_ap.dcm', 'xray.dcm')
  expect(status.state, serverLog).toBe('done')
  const manifest = await (await fetch(`${base}/results/${job}/manifest.json`)).json()
  expect(manifest.kind).toBe('xray_2d')
  expect(manifest.xray.resolved).toMatchObject({ region: 'knee', view: 'AP', side: 'L' })

  await open(page, job)
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible()
  await expect(page.getByTestId('xray-region').locator('option')).toHaveCount(14) // "Choose…" + the 13 from the server
  await expect(page.getByTestId('xray-region')).toHaveValue('knee')
  await expect(page.getByTestId('xray-view')).toHaveValue('AP')
  await expect(page.getByTestId('xray-side').getByRole('radio', { name: /^Left/ })).toBeChecked()
  await expect(page.locator('.xc-tag')).toHaveCount(3) // "from the file" on body area, view and side
  await expect(page.getByTestId('xray-viewer')).toHaveCount(0) // A5: locked until Confirm
  await shot(page, 'real_server_confirm_form.png')

  await page.getByTestId('xray-confirm').click()
  await waitSkeleton(page)
  expect(await accentedSides(page)).toEqual(['L'])
  let info = intakeOf(job)
  expect(info.xray_confirmed).toMatchObject({ region: 'knee', view: 'AP', side: 'L', flipped: false, by: 'file_confirmed' })
  expect(info.xray_confirmed.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)

  // B4 / B5 / E4: change to the right side after viewing; the highlight follows, the server logs the override
  const box = page.getByTestId('xray-change')
  await box.locator('summary').click()
  await box.getByRole('radio', { name: 'Right' }).check()
  await page.getByTestId('xray-change-apply').click()
  await expect.poll(() => accentedSides(page)).toEqual(['R'])
  info = intakeOf(job)
  expect(info.xray_confirm_history.map((h: { side: string }) => h.side)).toEqual(['L', 'R'])
  expect(info.xray_confirmed).toMatchObject({ side: 'R', by: 'user', side_differs_from_file: true, file_side: { ImageLaterality: 'L', Laterality: 'L' } })
  for (const key of ['PatientSex', 'PatientAge', 'PatientBirthDate']) expect(JSON.stringify(info)).not.toContain(key) // F2, F3
  await page.getByTestId('xray-about-open').click()
  await expect(page.getByTestId('xray-history').getByRole('listitem')).toHaveCount(2)
  await shot(page, 'real_server_knee_changed_to_right.png')

  // a reload reopens the confirmed view (the server wrote xray.confirmed into the manifest)
  await page.reload()
  await waitSkeleton(page)
  expect(await accentedSides(page)).toEqual(['R'])
  await page.getByTestId('xray-about-open').click()
  await expect(page.getByTestId('xray-history').getByRole('listitem')).toHaveCount(2)

  // the server refuses an invalid confirm (a paired region with no side) with a plain 400
  const bad = await fetch(`${base}/api/jobs/${job}/xray/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region: 'knee', view: 'AP', side: null, flipped: false }) })
  expect(bad.status).toBe(400)
  expect(errors).toEqual([])
})

for (const [name, file, upName, copy] of [
  ['e5_volume_in_xray', 'ct_slice.dcm', 'xray.dcm', XRAY_COPY.e5Volume],
  ['e8_undecodable', 'damaged.png', 'xray.png', XRAY_COPY.e8Undecodable],
  ['e11_multi_upload', 'three.zip', 'scan.zip', XRAY_COPY.e11MultiUpload],
  ['p4_heic_upload', 'photo.heic', 'xray.heic', XRAY_COPY.heic],
] as const) {
  test(`real server: ${name} is refused with the viewer's copy, no 3D view`, async ({ page }) => {
    const { job, status } = await upload(file, upName)
    expect(status.state, serverLog).toBe('failed')
    expect(status.error_class).toBe('input_refused')
    expect(status.error).toBe(copy) // server message === viewer copy, word for word
    expect(fs.existsSync(path.join(data, 'jobs', job, 'result', 'manifest.json'))).toBe(false) // nothing processed
    await open(page, job)
    await expect(page.getByTestId('job-error')).toHaveText(copy)
    await expect(page.getByTestId('job-failed')).not.toContainText('Suggested:')
    await expect(page.getByRole('link', { name: 'Upload another X-ray' })).toBeVisible()
    await expect(page.getByTestId('xray-result')).toHaveCount(0)
    await expect(page.locator('canvas')).toHaveCount(0)
    await shot(page, `${name}_real_server.png`)
  })
}

test('real server, through the upload page: notice (ANN-77), redaction (ANN-78), sign-in (ANN-30), confirm form (ANN-67)', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const created: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/jobs') created.push(new URL(r.url()).search)
  })
  // ANN-82: a signed-in user lands on My cases; New upload opens the upload page
  await page.goto(`${base}/`)
  await expect(page.getByRole('heading', { name: 'My cases' })).toBeVisible()
  await page.getByRole('button', { name: 'New upload' }).click()
  // ANN-77: the file picker is behind the notice; the retention line is worded from GET /api/config (none set here)
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await expect(page.getByTestId('notice-retention')).toHaveCount(0)
  await acceptNotice(page)
  // ANN-78: the X-ray is checked for printed details in the browser before anything is sent
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles(path.join(tmp, 'in', 'knee_left_ap.dcm'))
  const send = page.getByRole('button', { name: 'Upload this X-ray' })
  await expect(send).toBeVisible()
  if (await send.isDisabled()) await page.getByRole('button', { name: 'Nothing to hide' }).click()
  expect(created).toEqual([]) // nothing leaves the browser before Upload
  await send.click()

  // the upload page opens the result; the job carries the consent record and belongs to the (dev) user
  await page.waitForURL(/[?&]job=[0-9a-f]{24}/, { timeout: 90_000 })
  const job = new URL(page.url()).searchParams.get('job')!
  expect(created).toHaveLength(1)
  const q = new URLSearchParams(created[0])
  expect(q.get('notice_version')).toBe(NOTICE_VERSION)
  expect(q.get('consent_at')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/)
  const st = JSON.parse(fs.readFileSync(path.join(data, 'jobs', job, 'status.json'), 'utf8'))
  expect(st.notice_version).toBe(NOTICE_VERSION)
  expect(st.consent_at).toBeTruthy()
  expect(st.owner_id).toMatch(/^[0-9a-f]{32}$/)
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible({ timeout: 60_000 })
  await expect(page.getByTestId('xray-region')).toHaveValue('knee')

  // ANN-82: the case is in My cases (real GET /api/cases): an X-ray with its server-made thumbnail, one tap to open
  await page.goto(`${base}/`)
  const card = page.locator(`[data-testid="case-card"][data-job="${job}"]`)
  await expect(card).toContainText('X-ray')
  await expect(card).toContainText('Ready')
  await expect.poll(() => card.locator('img').evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await card.locator('a.case-open').click()
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible({ timeout: 60_000 })
  expect(errors).toEqual([])
})
