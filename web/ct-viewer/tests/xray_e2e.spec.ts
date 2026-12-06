import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { py, shot, startUploadServer, type UploadServer } from './e2e/server'

// ANN-67 X4 end to end: real synthetic files are uploaded through the upload page to the REAL server
// (tests/e2e/server.ts, the ANN-74 harness): E5 (CT/MR in the X-ray flow), E8 (undecodable), E9 (phone photo),
// E11 (several X-rays), plus the confirm happy path. Inputs come from tests/e2e/x4_synthetic_xray.py until X3b's
// scripts/make_synthetic_xray.py lands (design §5e). Synthetic only: "TEST^SYNTHETIC", no dates.
//
// Parts that need X3b's server work (error_code, the v2 `xray_reference` manifest, the confirm PUT, deleting a refused
// job) check for it at run time: without it the test is SKIPPED with the reason, never passed. After integration
// (X3b/X6 → X4) they run in full.

type Inputs = Record<string, string> & { knee_dx: string; three_dx_zip: string; photo_gps: string; corrupt_png: string; ct_slice: string }

const COPY = {
  e5: 'This looks like a CT or MRI scan, not an X-ray.',
  e8: "We couldn't read the image in this file.",
  e9: 'Photos of X-ray films can be distorted.',
  e11: 'One X-ray at a time for now. Upload the next one after this.',
}
const NEEDS_X3B = 'needs X3b (ANN-67 server work), not on this branch yet'

let tmp = ''
let server: UploadServer
let base = ''
let files: Inputs
let ctZip = ''

test.describe.configure({ mode: 'serial' })
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-xray-e2e-'))
  files = JSON.parse(py(['web/ct-viewer/tests/e2e/x4_synthetic_xray.py', tmp]))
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
  await expect(page.getByTestId('xray-reference')).toHaveCount(0)
  test.skip(st.error_code === undefined, `error_code xray_volume ${NEEDS_X3B}; server said: ${st.error}`)
  expect(st.error_code).toBe('xray_volume')
  await expect(page.getByTestId('job-failed').first().getByTestId('job-error')).toHaveText(COPY.e5, { timeout: 30_000 })
  await shot(page, 'e5_volume_in_xray')
})

test('e8_undecodable: a corrupt PNG is refused (no server error, no 3D view)', async ({ page }) => {
  const { job } = await upload(page, files.corrupt_png)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('failed')
  expect(st.error_class).toBe('input_refused')
  await expect(page.getByTestId('xray-reference')).toHaveCount(0)
  test.skip(st.error_code === undefined, `error_code xray_unreadable ${NEEDS_X3B}; server said: ${st.error}`)
  expect(st.error_code).toBe('xray_unreadable')
  await expect(page.getByTestId('job-failed').first().getByTestId('job-error')).toHaveText(COPY.e8, { timeout: 30_000 })
  await shot(page, 'e8_undecodable')
})

test('e9_phone_photo: a JPEG with GPS is accepted, the display PNG has no EXIF, region and side are asked', async ({ page }) => {
  const { job } = await upload(page, files.photo_gps)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('done')
  const manifest = (await api(`/results/${job}/manifest.json`)).json
  const display = manifest?.kind === 'xray_reference' ? manifest.images[0].file : (manifest?.image ?? 'xray.png')
  const png = Buffer.from(await (await fetch(`${base}/results/${job}/${display}`)).arrayBuffer())
  expect(png.subarray(1, 4).toString('latin1')).toBe('PNG')
  for (const marker of ['eXIf', 'Exif', 'GPS', 'SYNTHETIC CAMERA']) expect(png.includes(Buffer.from(marker, 'latin1')), marker).toBe(false)
  test.skip(manifest?.kind !== 'xray_reference', `v2 manifest ${NEEDS_X3B}; got kind ${manifest?.kind}`)
  const form = page.getByTestId('xray-confirm-form')
  await expect(form).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('confirm-region')).toHaveValue('')
  await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e9)
  await shot(page, 'e9_phone_photo')
})

// The main demo path is a phone photo of a film (decisions D-012/D-013): a film on a table, against a light box or a
// screen, with glare, tilted, with an edge cropped, and a portrait photo stored sideways with EXIF Orientation 6.
// Photos carry no tags, so every one must arrive at the form with Body area and Side empty.
for (const scene of ['table', 'lightbox', 'screen', 'glare', 'tilt', 'cropped', 'exif_rotated', 'large']) {
  test(`e9_phone_photo (${scene}): accepted, no EXIF in the display image, body area and side are asked`, async ({ page }) => {
    const { job } = await upload(page, files[`photo_${scene}`])
    expect(job).not.toBeNull()
    const st = await finalStatus(job!)
    expect(st.state, st.error).toBe('done')
    const manifest = (await api(`/results/${job}/manifest.json`)).json
    const display = manifest?.kind === 'xray_reference' ? manifest.images[0].file : (manifest?.image ?? 'xray.png')
    const png = Buffer.from(await (await fetch(`${base}/results/${job}/${display}`)).arrayBuffer())
    for (const marker of ['eXIf', 'Exif', 'GPS', 'SYNTHETIC CAMERA']) expect(png.includes(Buffer.from(marker, 'latin1')), marker).toBe(false)
    test.skip(manifest?.kind !== 'xray_reference', `v2 manifest ${NEEDS_X3B}; got kind ${manifest?.kind}`)
    const dims = manifest.images[0].dimensions
    // the scenes are 1600 x 1200 (landscape), the 12 MP one 4032 x 3024; the EXIF-rotated file is stored 1200 x 1600
    // and must be turned back (the display long edge stays under the 4096 cap, so nothing is scaled)
    expect(dims, 'the photo is shown the way the phone saw it').toEqual(scene === 'large' ? { rows: 3024, columns: 4032 } : { rows: 1200, columns: 1600 })
    await expect(page.getByTestId('xray-confirm-form')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('confirm-region')).toHaveValue('')
    await expect(page.getByTestId('confirm-view')).toHaveValue('')
    await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e9)
    await page.getByTestId('confirm-region').selectOption('knee') // a sided region: Side is shown, empty and required
    for (const name of ['Left', 'Right', 'Both']) await expect(page.getByTestId('confirm-side').getByRole('radio', { name })).not.toBeChecked()
    await expect(page.getByTestId('confirm-submit')).toBeDisabled()
    await shot(page, `e9_phone_photo_${scene}`)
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
  const code = await failed.getAttribute('data-error-code')
  test.skip(code === null, `error_code xray_one_at_a_time ${NEEDS_X3B}; page said: ${await page.getByTestId('upload-failed-message').textContent()}`)
  await expect(page.getByTestId('upload-failed-message')).toHaveText(COPY.e11)
  await failed.scrollIntoViewIfNeeded() // the card sits below the drop zone: keep it in the evidence screenshot
  await shot(page, 'e11_multi_upload')
})

test('a5_locked (end to end): a DX knee opens the confirm form; Confirm unlocks the reference view', async ({ page }) => {
  const { job } = await upload(page, files.knee_dx)
  expect(job).not.toBeNull()
  const st = await finalStatus(job!)
  expect(st.state).toBe('done')
  const manifest = (await api(`/results/${job}/manifest.json`)).json
  test.skip(manifest?.kind !== 'xray_reference', `v2 manifest and confirm PUT ${NEEDS_X3B}; got kind ${manifest?.kind}`)
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'true', { timeout: 30_000 })
  await expect(page.getByTestId('confirm-region')).toHaveValue('knee')
  await expect(page.getByTestId('confirm-submit')).toBeDisabled() // no laterality in the file: Side is required (E3)
  await page.getByTestId('confirm-side').getByRole('radio', { name: 'Left' }).check()
  await page.getByTestId('confirm-submit').click()
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'false')
  const after = (await api(`/results/${job}/manifest.json`)).json
  expect(after.images[0].confirmed).toMatchObject({ region: 'knee', view: 'AP', side: 'L', revision: 1 })
})
