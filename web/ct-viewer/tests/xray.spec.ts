import { expect, test } from '@playwright/test'
import { acceptNotice } from './helpers'
import zlib from 'node:zlib'
import { VOCABULARY } from './xray_helpers'

// ANN-65: a single X-ray (DICOM, PNG or JPEG) shows the burned-in text warning before anything is uploaded, then
// uploads under a generic name; an `xray_2d` result opens as a labelled 2D image. The job API and result folder are
// stubbed; the image is a small synthetic PNG generated here (no patient data).

const JOB = 'abcdef0123456789abcdef03'
const WARNING = 'X-rays can show names or hospital details inside the image.'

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
  const parts: Buffer[] = []
  await page.route('**/api/jobs?**', (r) => {
    created.push(new URL(r.request().url()).search)
    return r.fulfill({ json: { job: JOB } })
  })
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => {
    parts.push(r.request().postDataBuffer() ?? Buffer.alloc(0))
    return r.fulfill({ json: { received: 1, size: PNG.length } })
  })
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => r.fulfill({ json: { job: JOB, position: 0 } }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'running', step: 'reading' } }))
  await page.goto('./')
  await acceptNotice(page)
  await expect(page.locator('input[type=file][multiple]:not([webkitdirectory])')).toHaveAttribute('accept', /\.dcm.*\.png.*\.jpg.*\.jpeg/)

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
  // ANN-78: a PNG must be checked for printed details first (redact.spec.ts covers drawing boxes)
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeDisabled()
  await page.getByRole('button', { name: 'Nothing to hide' }).click()
  await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(created).toHaveLength(1)
  const q = new URLSearchParams(created[0])
  expect(q.get('name')).toBe('xray.png') // the original file name never leaves the browser
  expect(q.get('modality')).toBeNull()
  expect(parts).toHaveLength(1) // one image, not a ZIP: re-encoded in the browser as PNG (ANN-78)
  expect(parts[0].subarray(1, 4).toString('latin1')).toBe('PNG')
})

test('a DICOM X-ray file also gets the warning; the CT / MRI choice is unchanged', async ({ page }) => {
  await page.goto('./')
  await acceptNotice(page)
  await expect(page.getByRole('radio', { name: 'CT' })).toBeChecked()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'IM0001.dcm', mimeType: 'application/dicom', buffer: Buffer.alloc(200) })
  await expect(page.getByTestId('xray-warning')).toHaveText(WARNING)
  await page.getByRole('button', { name: 'Choose another file' }).click()
  await page.getByRole('radio', { name: 'MRI' }).check()
  await expect(page.getByRole('radio', { name: 'MRI' })).toBeChecked()
})

test('an xray_2d result opens as a labelled 2D image on the confirm form', async ({ page }) => {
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
  await page.route('**/api/xray/regions', (r) => r.fulfill({ json: VOCABULARY })) // the server's GET /api/xray/regions
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'manifest.json') return r.fulfill({ json: manifest })
    if (name === 'xray.png') return r.fulfill({ body: PNG, contentType: 'image/png' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  const view = page.getByTestId('xray-result')
  await expect(view.getByText('2D X-ray', { exact: true })).toBeVisible()
  // ANN-67: the result opens on the confirm form with a thumbnail (a manifest written before ANN-67, without
  // `xray.resolved`, still opens: nothing is pre-filled)
  const img = view.getByRole('img', { name: 'Your X-ray (small preview)' })
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(48)
  await expect(view.getByTestId('scan-warnings')).toContainText('names or details printed on it')
  await expect(view.getByText(/reference anatomy from a public dataset, not the patient's own anatomy/)).toBeVisible()
  await expect(page.getByRole('tab', { name: '3D model' })).toHaveCount(0)
  expect(errors).toEqual([])
})
