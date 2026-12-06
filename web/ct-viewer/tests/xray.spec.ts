import { expect, test, type Page } from '@playwright/test'
import zlib from 'node:zlib'
import { shot } from './e2e/server'

// ANN-65: a single X-ray (DICOM, PNG or JPEG) shows the burned-in text warning before anything is uploaded, then
// uploads under a generic name; an `xray_2d` result opens as a labelled 2D image. The job API and result folder are
// stubbed; the image is a small synthetic PNG generated here (no patient data).

const JOB = 'abcdef0123456789abcdef03'
const WARNING = 'X-rays can show names or hospital details inside the image. Crop them out before uploading.'

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

function crc32(buf: Buffer): number {
  let c = ~0
  for (const b of buf) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

/** An 8-bit greyscale PNG with a bright vertical bar on a dark background. */
function syntheticPng(w: number, h: number): Buffer {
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
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // greyscale
  const raw = Buffer.alloc((w + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = Math.abs(x - w / 2) < w / 8 ? 230 : 40
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

const PNG = syntheticPng(48, 64)

test('choosing an X-ray shows the warning before uploading, then uploads under a generic name', async ({ page }) => {
  const created: string[] = []
  const parts: number[] = []
  await page.route('**/api/jobs?**', (r) => {
    created.push(new URL(r.request().url()).search)
    return r.fulfill({ json: { job: JOB } })
  })
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => {
    parts.push(r.request().postDataBuffer()?.length ?? 0)
    return r.fulfill({ json: { received: 1, size: PNG.length } })
  })
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => r.fulfill({ json: { job: JOB, position: 0 } }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'running', step: 'reading' } }))
  await page.goto('./')
  await expect(page.locator('input[type=file]:not([webkitdirectory])')).toHaveAttribute('accept', /\.dcm.*\.png.*\.jpg.*\.jpeg/)
  await page.getByRole('checkbox').check()

  // "Choose another file" goes back without uploading
  let chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'Doe_John_knee.png', mimeType: 'image/png', buffer: PNG })
  await expect(page.getByTestId('xray-warning')).toHaveText(WARNING)
  await page.getByRole('button', { name: 'Choose another file' }).click()
  await expect(page.getByText('Drop the scan here')).toBeVisible()
  expect(created).toEqual([])

  chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'Doe_John_knee.PNG', mimeType: 'image/png', buffer: PNG })
  await expect(page.getByText(WARNING, { exact: true })).toBeVisible()
  expect(created).toEqual([]) // nothing is sent before the user confirms
  await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(created).toHaveLength(1)
  const q = new URLSearchParams(created[0])
  expect(q.get('name')).toBe('xray.png') // the original file name never leaves the browser
  expect(q.get('modality')).toBeNull()
  expect(parts).toEqual([PNG.length]) // the file itself, not a ZIP
})

test('a DICOM X-ray file also gets the warning; the CT / MRI choice is unchanged', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByRole('radio', { name: 'CT' })).toBeChecked()
  await page.getByRole('checkbox').check()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'IM0001.dcm', mimeType: 'application/dicom', buffer: Buffer.alloc(200) })
  await expect(page.getByTestId('xray-warning')).toHaveText(WARNING)
  await page.getByRole('button', { name: 'Choose another file' }).click()
  await page.getByRole('radio', { name: 'MRI' }).check()
  await expect(page.getByRole('radio', { name: 'MRI' })).toBeChecked()
})

test('an xray_2d result opens as a labelled 2D image', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const manifest = {
    version: 1,
    kind: 'xray_2d',
    modality: 'DX',
    image: 'xray.png',
    dimensions: { rows: 64, columns: 48 },
    pixel_spacing_mm: [0.15, 0.2],
    pixel_spacing_source: 'PixelSpacing',
    xray: { modality: 'DX', BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L', Laterality: null, PixelSpacing: [0.15, 0.2], ImagerPixelSpacing: null, rows: 64, columns: 48 },
    reference_anatomy: { patient_specific_3d: false, note: "A single X-ray is a 2D image. Any 3D body shown with it is reference anatomy from a public dataset, not the patient's own anatomy." },
    structures: [],
    volumes: {},
    warnings: ['This image may have names or details printed on it.'],
    processing: { segmentation: 'skipped', meshing: 'skipped' },
    study: { study_date: null, series_description: 'Uploaded X-ray', study_hash: JOB.slice(0, 12) },
  }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'done', step: 'done' } }))
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'manifest.json') return r.fulfill({ json: manifest })
    if (name === 'xray.png') return r.fulfill({ body: PNG, contentType: 'image/png' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  const view = page.getByTestId('xray-result')
  await expect(view.getByText('2D X-ray', { exact: true })).toBeVisible()
  const img = view.getByRole('img', { name: 'Your X-ray (display copy)' })
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(48)
  await expect(view.getByTestId('scan-warnings')).toContainText('names or details printed on it')
  await expect(view.getByText(/reference anatomy from a public dataset, not the patient's own anatomy/)).toBeVisible()
  await expect(page.getByRole('tab', { name: '3D model' })).toHaveCount(0)
  expect(errors).toEqual([])
})

// ---- ANN-67 X4: E11 (one X-ray at a time) on the upload page, and the X-ray failure copy (E5, E8)

const E11 = 'One X-ray at a time for now. Upload the next one after this.'

/** Record every API call the upload page makes; job creation, parts and start answer like the server. */
async function stubUploadApi(page: Page, series?: { status: number; json: unknown }) {
  const calls: string[] = []
  page.on('request', (r) => {
    const u = new URL(r.url())
    if (u.pathname.startsWith('/api/')) calls.push(`${r.method()} ${u.pathname}`)
  })
  await page.route('**/api/jobs?**', (r) => r.fulfill({ json: { job: JOB } }))
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => r.fulfill({ json: { received: 1, size: 1 } }))
  await page.route(`**/api/jobs/${JOB}/series`, (r) => r.fulfill(series ?? { json: { kind: 'dicom', selectable: false, default: null, candidates: [] } }))
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => r.fulfill({ json: { job: JOB, position: 0 } }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill(r.request().method() === 'DELETE' ? { json: { deleted: true } } : { json: { state: 'running', step: 'reading' } }))
  await page.goto('./')
  await page.getByRole('checkbox').check()
  return calls
}

async function pickFiles(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles(files)
}

test('e11_multi_upload: several X-ray images picked together are refused before anything is uploaded', async ({ page }) => {
  const calls = await stubUploadApi(page)
  await pickFiles(page, [
    { name: 'knee_1.png', mimeType: 'image/png', buffer: PNG },
    { name: 'knee_2.jpg', mimeType: 'image/jpeg', buffer: PNG },
  ])
  const failed = page.getByTestId('upload-failed')
  await expect(failed).toHaveAttribute('data-error-code', 'xray_one_at_a_time')
  await expect(page.getByTestId('upload-failed-message')).toHaveText(E11)
  await failed.scrollIntoViewIfNeeded() // the card sits below the drop zone: keep it in the evidence screenshot
  await shot(page, 'e11_multi_upload_client')
  expect(calls).toEqual([]) // no job, no upload
  await page.getByRole('button', { name: 'Try another scan' }).click()
  await expect(page.getByText('Drop the scan here')).toBeVisible()
})

const HEIC = "iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it again."

test('e9_heic: a .heic or .heif pick uploads nothing and shows the plain message', async ({ page }) => {
  const calls = await stubUploadApi(page)
  await expect(page.locator('input[type=file]:not([webkitdirectory])')).toHaveAttribute('accept', /\.heic.*\.heif/) // pickable, so the person gets the message
  for (const file of [
    { name: 'IMG_0042.HEIC', mimeType: 'image/heic', buffer: Buffer.alloc(300, 1) },
    { name: 'IMG_0043.heif', mimeType: '', buffer: Buffer.alloc(300, 2) }, // some browsers give no type for these
  ]) {
    await pickFiles(page, [file])
    const failed = page.getByTestId('upload-failed')
    await expect(failed).toHaveAttribute('data-error-code', 'heic_not_supported')
    await expect(page.getByTestId('upload-failed-message')).toHaveText(HEIC)
    if (file.name.endsWith('.HEIC')) {
      await failed.scrollIntoViewIfNeeded() // the card sits below the drop zone
      await shot(page, 'e9_heic')
    }
    expect(calls).toEqual([]) // no job, no upload
    await page.getByRole('button', { name: 'Try another scan' }).click()
    await expect(page.getByText('Drop the scan here')).toBeVisible()
  }
  // a JPEG picked together with a HEIC photo is refused too: the HEIC is the problem to name
  await pickFiles(page, [
    { name: 'a.jpg', mimeType: 'image/jpeg', buffer: PNG },
    { name: 'b.heic', mimeType: 'image/heic', buffer: Buffer.alloc(300, 3) },
  ])
  await expect(page.getByTestId('upload-failed-message')).toHaveText(HEIC)
  expect(calls).toEqual([])
})

test('e11_multi_upload: several .dcm files are not blocked in the browser (they may be one CT series)', async ({ page }) => {
  const calls = await stubUploadApi(page)
  await pickFiles(page, [1, 2, 3].map((n) => ({ name: `IM000${n}.dcm`, mimeType: 'application/dicom', buffer: Buffer.alloc(200, n) })))
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(calls).toContain(`POST /api/jobs/${JOB}/start`)
})

test('e11_multi_upload: a 422 xray_one_at_a_time at /series shows the copy, starts nothing and deletes the job', async ({ page }) => {
  // the X3b answer (FastAPI puts a dict detail under `detail`)
  const calls = await stubUploadApi(page, { status: 422, json: { detail: { error_code: 'xray_one_at_a_time', message: 'This ZIP holds 3 X-ray images.' } } })
  await pickFiles(page, [{ name: 'xrays.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'latin1') }])
  await expect(page.getByTestId('upload-failed')).toHaveAttribute('data-error-code', 'xray_one_at_a_time')
  await expect(page.getByTestId('upload-failed-message')).toHaveText(E11)
  await expect.poll(() => calls).toContain(`DELETE /api/jobs/${JOB}`)
  expect(calls).not.toContain(`POST /api/jobs/${JOB}/start`)
})

test('e11_multi_upload: an X-ray listing that refuses the ZIP is never started and the job is deleted', async ({ page }) => {
  const error = 'This ZIP holds 3 X-ray images. Upload one X-ray at a time, as a single DICOM file, PNG or JPEG.'
  const calls = await stubUploadApi(page, {
    status: 200,
    json: { kind: 'xray', selectable: false, default: null, error, candidates: [{ id: null, name: 'X-ray image', usable: false, default: false, problems: [error] }] },
  })
  await pickFiles(page, [{ name: 'xrays.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'latin1') }])
  await expect(page.getByTestId('upload-failed-message')).toHaveText(error)
  await expect.poll(() => calls).toContain(`DELETE /api/jobs/${JOB}`)
  expect(calls).not.toContain(`POST /api/jobs/${JOB}/start`)
})

test('e11_multi_upload: an older server 422 without a code still shows its own message', async ({ page }) => {
  await stubUploadApi(page, { status: 422, json: { detail: 'This ZIP holds 2 X-ray images. Upload one X-ray at a time, as a single DICOM file, PNG or JPEG.' } })
  await pickFiles(page, [{ name: 'xrays.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'latin1') }])
  await expect(page.getByTestId('upload-failed-message')).toHaveText(/This ZIP holds 2 X-ray images/)
  await expect(page.getByTestId('upload-failed')).not.toHaveAttribute('data-error-code', /./)
})

for (const [code, ac, copy] of [
  ['xray_unreadable', 'e8_undecodable', "We couldn't read the image in this file."],
  ['xray_volume', 'e5_volume_in_xray', 'This looks like a CT or MRI scan, not an X-ray.'],
] as const) {
  test(`${ac}: a failed X-ray job with error_code ${code} shows the AC copy, no 3D view`, async ({ page }) => {
    await page.route(`**/api/jobs/${JOB}`, (r) =>
      r.fulfill({ json: { state: 'failed', step: 'reading', error: 'Server text that the copy replaces.', error_class: 'input_refused', error_code: code, retryable: false } }),
    )
    await page.route((url) => url.pathname.startsWith('/r/'), (r) => r.fulfill({ status: 404, body: '' }))
    await page.goto(`./?result=/r/&job=${JOB}`)
    const failed = page.getByTestId('job-failed').first()
    await expect(failed).toHaveAttribute('data-error-code', code)
    await expect(failed.getByTestId('job-error')).toHaveText(copy)
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0) // refused input: retrying gives the same answer
    await expect(page.getByTestId('xray-reference')).toHaveCount(0)
    await shot(page, `${ac}_screen`)
  })
}
