import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { py, shot, startUploadServer, type UploadServer } from './e2e/server'

// ANN-67 X4 end to end: real synthetic files are uploaded through the upload page to the REAL server
// (tests/e2e/server.ts, the ANN-74 harness). Covers E5 (CT/MR in the X-ray flow), E8 (undecodable), E9 (phone photos:
// the demo's MAIN path, per scene), E11 (several X-rays) and the confirm happy path.
// Every X-ray input comes from scripts/make_synthetic_xray.py (X3b / P2); the one CT slice from tests/e2e/x4_ct_slice.py.
// Synthetic only: fixed dummy names, no dates, no real images.

const COPY = {
  e5: 'This looks like a CT or MRI scan, not an X-ray.',
  e8: "We couldn't read the image in this file.",
  e9: 'Photos of X-ray films can be distorted.',
  e11: 'One X-ray at a time for now. Upload the next one after this.',
}
// what a phone writes into a photo's EXIF (the generator's fixed dummies): none may reach the display image
const EXIF_MARKERS = ['eXIf', 'Exif', 'GPS', 'SyntheticPhone', 'SYNTHETIC ARTIST', 'Model X']

// P3: one test per photo set-up. `size` is the WxH the photo has when displayed upright.
const PHOTO_SCENES: { id: string; args: string[]; size?: [number, number] }[] = [
  { id: 'table', args: ['--scene', 'table'] },
  { id: 'lightbox', args: ['--scene', 'lightbox'] },
  { id: 'glare', args: ['--scene', 'glare'] },
  { id: 'tilt', args: ['--scene', 'table', '--tilt', '12'] },
  { id: 'crop', args: ['--scene', 'table', '--crop', '15'], size: [1020, 1600] }, // 15 % of the 1200 px width is cut off
  // a portrait shot stored sideways with EXIF Orientation 6, and a 12 megapixel photo (3000 x 4000)
  { id: 'exif_rotated', args: ['--scene', 'table', '--exif-orientation', '6'] },
  { id: 'large_12mpx', args: ['--scene', 'lightbox', '--size', '3000x4000'], size: [3000, 4000] },
]

type Inputs = Record<string, string>

let tmp = ''
let server: UploadServer
let base = ''
let files: Inputs = {}
let ctZip = ''

test.describe.configure({ mode: 'serial' })
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

/** Write one input with scripts/make_synthetic_xray.py and return its path. */
function gen(kind: string, name: string, ...args: string[]): string {
  const out = JSON.parse(py(['scripts/make_synthetic_xray.py', tmp, kind, '--name', name, ...args, '--json']))
  return out.files[0]
}

test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-xray-e2e-'))
  files = {
    knee_dx: gen('dx', 'knee_dx.dcm', '--image-laterality', 'none'), // no side in the file: Side is required (E3)
    three_dx_zip: gen('zip', 'three_dx.zip', '--count', '3', '--zip-kind', 'dx'),
    photo_gps: gen('jpeg', 'photo_gps.jpg'), // a JPEG with EXIF and GPS
    corrupt_png: gen('corrupt-png', 'corrupt.png'),
    ct_slice: JSON.parse(py(['web/ct-viewer/tests/e2e/x4_ct_slice.py', tmp])).ct_slice,
  }
  for (const s of PHOTO_SCENES) files[`photo_${s.id}`] = gen('photo', `photo_${s.id}.jpg`, ...s.args)
  ctZip = JSON.parse(py(['scripts/make_synthetic_dicom.py', path.join(tmp, 'synthetic_ct.zip'), '--json'])).zip
  server = await startUploadServer({ noSegmentation: true })
  base = server.base
})

test.afterAll(async () => {
  await server?.stop()
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const api = async (p: string) => {
  const r = await fetch(`${base}${p}`)
  return { status: r.status, json: r.ok ? await r.json() : null }
}

/** Upload one file through the upload page. Returns the job id once the viewer opens, or null if the page refused it. */
async function upload(page: Page, file: string): Promise<{ job: string | null; calls: string[] }> {
  const calls: string[] = []
  page.on('request', (r) => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/')) calls.push(`${r.method()} ${u.pathname}`)
  })
  await page.goto(`${base}/`)
  await page.getByRole('checkbox').check()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles(file)
  if (/\.(dcm|png|jpe?g)$/i.test(file)) await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  const opened = page.waitForURL(/[?&]job=[0-9a-f]{24}/, { timeout: 90_000 }).then(() => 'opened' as const)
  const refused = page.getByTestId('upload-failed').waitFor({ timeout: 90_000 }).then(() => 'refused' as const)
  const outcome = await Promise.race([opened, refused])
  return { job: outcome === 'opened' ? new URL(page.url()).searchParams.get('job') : null, calls }
}

async function finalStatus(job: string) {
  await expect.poll(async () => (await api(`/api/jobs/${job}`)).json?.state, { timeout: 60_000 }).toMatch(/^(done|failed)$/)
  return (await api(`/api/jobs/${job}`)).json
}

/** The finished job's v2 manifest and its display image bytes (no EXIF/GPS may be in them). */
async function resultOf(job: string) {
  const manifest = (await api(`/results/${job}/manifest.json`)).json
  expect(manifest?.kind).toBe('xray_reference')
  const png = Buffer.from(await (await fetch(`${base}/results/${job}/${manifest.images[0].file}`)).arrayBuffer())
  expect(png.subarray(1, 4).toString('latin1')).toBe('PNG')
  for (const marker of EXIF_MARKERS) expect(png.includes(Buffer.from(marker, 'latin1')), `display image holds "${marker}"`).toBe(false)
  return manifest
}

test('e5_volume_in_xray: a CT ZIP goes to the CT viewer and creates no X-ray job', async ({ page }) => {
  const { job } = await upload(page, ctZip)
  expect(job).not.toBeNull()
  await expect(page.getByTestId('xray-confirm')).toHaveCount(0) // no X-ray step on the upload page
  const preview = await api(`/results/${job}/preview.json`)
  expect(preview.json?.stage).toBe('preview')
  expect(preview.json?.modality).toBe('CT')
  const manifest = await api(`/results/${job}/manifest.json`)
  expect(String(manifest.json?.kind ?? '')).not.toMatch(/^xray/) // no manifest yet, or a CT one
  await expect(page.getByTestId('xray-reference')).toHaveCount(0)
})

test('e5_volume_in_xray: one CT slice uploaded as an X-ray is refused with the CT/MRI copy', async ({ page }) => {
  const { job } = await upload(page, files.ct_slice)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('failed')
  expect(st.error_class).toBe('input_refused') // never "internal"
  expect(st.error_code).toBe('xray_volume')
  await expect(page.getByTestId('xray-reference')).toHaveCount(0)
  await expect(page.getByTestId('job-failed').first().getByTestId('job-error')).toHaveText(COPY.e5, { timeout: 30_000 })
  await shot(page, 'e5_volume_in_xray')
})

test('e8_undecodable: a corrupt PNG is refused (no server error, no 3D view)', async ({ page }) => {
  const { job } = await upload(page, files.corrupt_png)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('failed')
  expect(st.error_class).toBe('input_refused')
  expect(st.error_code).toBe('xray_unreadable')
  await expect(page.getByTestId('xray-reference')).toHaveCount(0)
  await expect(page.getByTestId('job-failed').first().getByTestId('job-error')).toHaveText(COPY.e8, { timeout: 30_000 })
  await shot(page, 'e8_undecodable')
})

test('e9_phone_photo: a JPEG with GPS is accepted, the display PNG has no EXIF, region and side are asked', async ({ page }) => {
  const { job } = await upload(page, files.photo_gps)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('done')
  await resultOf(job!)
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('confirm-region')).toHaveValue('')
  await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e9)
  await shot(page, 'e9_phone_photo')
})

// The demo's main path (D-012/D-013): a phone photo of a film. Photos carry no tags, so every one must arrive at the
// form with Body area, View and Side empty and required; Confirm then opens the result.
for (const scene of PHOTO_SCENES) {
  test(`e9_photo_${scene.id}: upload, an empty confirm form, then the result`, async ({ page }) => {
    const { job } = await upload(page, files[`photo_${scene.id}`])
    expect(job).not.toBeNull()
    const st = await finalStatus(job!)
    expect(st.state, st.error).toBe('done')
    const manifest = await resultOf(job!)
    // shown the way the phone saw it: an EXIF-rotated file is turned back, and nothing is scaled below the 4096 cap
    const [w, h] = scene.size ?? [1200, 1600]
    expect(manifest.images[0].dimensions).toEqual({ rows: h, columns: w })
    expect(manifest.images[0].source_format).toBe('JPEG')

    const form = page.getByTestId('xray-confirm-form')
    await expect(form).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('confirm-region')).toHaveValue('')
    await expect(page.getByTestId('confirm-view')).toHaveValue('')
    await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e9)
    await page.getByTestId('confirm-region').selectOption('knee') // a sided region: Side appears, empty and required
    for (const name of ['Left', 'Right', 'Both']) await expect(page.getByTestId('confirm-side').getByRole('radio', { name })).not.toBeChecked()
    await expect(page.getByTestId('confirm-submit')).toBeDisabled()
    await shot(page, `e9_photo_${scene.id}_form`)

    await page.getByTestId('confirm-view').selectOption('AP')
    await page.getByTestId('confirm-side').getByRole('radio', { name: 'Left' }).check()
    await page.getByTestId('confirm-submit').click()
    await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'false', { timeout: 30_000 })
    const after = (await api(`/results/${job}/manifest.json`)).json
    expect(after.images[0].confirmed).toMatchObject({ region: 'knee', view: 'AP', side: 'L', region_source: 'user', revision: 1 })
    await shot(page, `e9_photo_${scene.id}_result`)
  })
}

test('e11_multi_upload: a ZIP with 3 X-rays is refused whole; nothing is started or kept', async ({ page }) => {
  const { job, calls } = await upload(page, files.three_dx_zip)
  expect(job).toBeNull()
  const failed = page.getByTestId('upload-failed')
  await expect(failed).toBeVisible()
  expect(calls.some((c) => /\/start$/.test(c))).toBe(false) // never queued
  const created = calls.find((c) => /^PUT \/api\/jobs\/[0-9a-f]{24}\/part$/.test(c))
  const id = created?.split('/')[3]
  expect(id).toBeTruthy()
  // the job folder is gone: X3b deletes it at /series, and the page also sends DELETE as a backstop
  await expect.poll(async () => (await api(`/api/jobs/${id}`)).status, { timeout: 15_000 }).toBe(404)
  await expect(failed).toHaveAttribute('data-error-code', 'xray_one_at_a_time')
  await expect(page.getByTestId('upload-failed-message')).toHaveText(COPY.e11)
  await failed.scrollIntoViewIfNeeded() // the card sits below the drop zone: keep it in the evidence screenshot
  await shot(page, 'e11_multi_upload')
})

test('a5_locked (end to end): a DX knee opens the confirm form; Confirm unlocks the reference view', async ({ page }) => {
  const { job } = await upload(page, files.knee_dx)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('done')
  await resultOf(job!)
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'true', { timeout: 30_000 })
  await expect(page.getByTestId('confirm-region')).toHaveValue('knee')
  await expect(page.getByTestId('confirm-submit')).toBeDisabled() // no laterality in the file: Side is required (E3)
  await page.getByTestId('confirm-side').getByRole('radio', { name: 'Left' }).check()
  await page.getByTestId('confirm-submit').click()
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'false')
  const after = (await api(`/results/${job}/manifest.json`)).json
  expect(after.images[0].confirmed).toMatchObject({ region: 'knee', view: 'AP', side: 'L', revision: 1 })
})
