import { expect, test, type Page, type Route } from '@playwright/test'
import { acceptNotice } from './helpers'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ANN-59: volume-only results (MR) open without a 3D model, without HU presets or HU wording, and show the
// manifest warnings; the upload page sends the CT / MRI choice for NIfTI-type files. The job API and result
// folder are stubbed; MR volumes are small synthetic NIfTI files generated here (no patient data).

const JOB = 'abcdef0123456789abcdef01'
const OUT = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'ct_platform', 'results', 'img')
const SHOTS = !!process.env.SCREENSHOTS
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return
  await page.waitForTimeout(2500)
  await page.screenshot({ path: path.join(OUT, `ANN-59_${name}.png`) })
}

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

/** A gzipped NIfTI-1 volume (int16, RAS sform) with a bright ellipsoid on a dim background. */
function syntheticNifti(dims: [number, number, number], spacing: [number, number, number]): Buffer {
  const [nx, ny, nz] = dims
  const hdr = Buffer.alloc(352)
  hdr.writeInt32LE(348, 0)
  ;[3, nx, ny, nz, 1, 1, 1, 1].forEach((v, i) => hdr.writeInt16LE(v, 40 + i * 2))
  hdr.writeInt16LE(4, 70) // DT_INT16
  hdr.writeInt16LE(16, 72)
  ;[1, spacing[0], spacing[1], spacing[2], 1, 1, 1, 1].forEach((v, i) => hdr.writeFloatLE(v, 76 + i * 4))
  hdr.writeFloatLE(352, 108)
  hdr.writeFloatLE(1, 112)
  hdr.writeUInt8(2, 123) // mm
  hdr.writeInt16LE(1, 254) // sform_code
  const origin = dims.map((n, i) => (-(n - 1) * spacing[i]) / 2)
  ;[spacing[0], 0, 0, origin[0]].forEach((v, i) => hdr.writeFloatLE(v, 280 + i * 4))
  ;[0, spacing[1], 0, origin[1]].forEach((v, i) => hdr.writeFloatLE(v, 296 + i * 4))
  ;[0, 0, spacing[2], origin[2]].forEach((v, i) => hdr.writeFloatLE(v, 312 + i * 4))
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(nx * ny * nz * 2)
  let k = 0
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const dx = (x - nx / 2) / (nx * 0.38), dy = (y - ny / 2) / (ny * 0.32), dz = (z - nz / 2) / (nz * 0.42)
        const r = Math.sqrt(dx * dx + dy * dy + dz * dz)
        const inner = Math.sqrt((dx - 0.25) ** 2 + dy * dy + dz * dz) < 0.3
        const v = r < 1 ? (inner ? 900 : 300 + Math.round(400 * (1 - r))) : 20
        data.writeInt16LE(v, 2 * k++)
      }
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

const VOLUMETRIC = syntheticNifti([48, 48, 48], [1, 1, 1])
const MULTISLICE = syntheticNifti([64, 64, 12], [0.8, 0.8, 5])
const HINTS = { method: 'percentile p1-p99', low: 40, high: 900, centre: 470, width: 860 }

function mrManifest(classification: 'volumetric' | '2d_multislice', warnings: string[]) {
  return {
    version: 1,
    units: 'm',
    axes: 'LPS',
    lps_to_gltf: [[-1, 0, 0, 0], [0, 0, 1, 0], [0, 1, 0, 0], [0, 0, 0, 1]],
    kind: 'volume_only',
    modality: 'MR',
    classification: { classification, rule: 'synthetic', measured: {} },
    display_window_hints: HINTS,
    intensity_units: 'MR signal intensity (arbitrary scanner units; not HU)',
    structures: [],
    volumes: { ct: 'ct.nii.gz', image: 'ct.nii.gz' },
    warnings,
    processing: { segmentation: 'skipped', meshing: 'skipped', reason: 'MR uploads are shown as a volume only; segmentation runs for CT.', warnings },
    study: { study_date: null, series_description: 'Uploaded MR', study_hash: JOB.slice(0, 12) },
  }
}

interface Stub {
  status: Record<string, unknown>
  jobPolls: number
}

async function stubMr(page: Page, opts: { status: Record<string, unknown>; manifest: object; preview?: object; volume: Buffer }): Promise<Stub> {
  const state: Stub = { status: opts.status, jobPolls: 0 }
  await page.route(`**/api/jobs/${JOB}`, (r) => {
    state.jobPolls++
    return r.fulfill({ json: state.status })
  })
  await page.route((url) => url.pathname.startsWith('/r/'), (r: Route) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'manifest.json') return state.status.state === 'done' ? r.fulfill({ json: opts.manifest }) : r.fulfill({ status: 404, body: '' })
    if (name === 'preview.json' && opts.preview) return r.fulfill({ json: opts.preview })
    if (name === 'ct.nii.gz' || name === 'ct_render.nii.gz') return r.fulfill({ body: opts.volume, contentType: 'application/octet-stream' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  return state
}

/** Visible text plus tooltips and accessible names of the whole page. */
async function allText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const attrs = [...document.querySelectorAll('[title],[aria-label],[aria-valuetext]')].flatMap((e) =>
      ['title', 'aria-label', 'aria-valuetext'].map((a) => e.getAttribute(a) ?? ''),
    )
    return [document.body.innerText, document.body.textContent ?? '', ...attrs].join('\n')
  })
}

const volumeReady = (page: Page) => page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })

test('volumetric MR opens on the 3D volume, without HU presets or HU wording', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await stubMr(page, { status: { state: 'done', step: 'done' }, manifest: mrManifest('volumetric', []), volume: VOLUMETRIC })
  await volumeReady(page)
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Rendered directly from your scan')).toBeVisible()
  const volume = page.locator('.volume-view')
  await expect(volume.getByRole('button', { name: 'Bone' })).toHaveCount(0)
  await expect(volume.getByRole('button', { name: 'Soft tissue' })).toHaveCount(0)
  await expect(page.getByTestId('scan-warnings')).toHaveCount(0)
  await shot(page, 'mr_volumetric_volume')

  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('model-none')).toContainText('No 3D model for this scan type')
  await expect(page.getByTestId('model-pending')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Downloads' })).toBeDisabled()

  await page.getByRole('tab', { name: 'Slices', exact: true }).click()
  await expect(page.getByTestId('slice-canvas').locator('canvas')).toBeVisible()
  await expect(page.getByText('Loading slices…')).toBeHidden({ timeout: 60_000 })
  const contrast = page.locator('.slice-view').getByRole('combobox', { name: 'Contrast' })
  await expect(contrast).toHaveValue('auto')
  await expect(contrast.locator('option')).toHaveText(['Scan default'])
  await expect(page.locator('.slice-view').getByRole('button', { name: 'Oblique' })).toBeDisabled()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByLabel('Colour overlay')).toHaveCount(0)

  const text = await allText(page)
  expect(text).not.toMatch(/\bHU\b|Hounsfield/)
  expect(text).not.toMatch(/Soft tissue|\bBone\b|Metal/)
  expect(errors).toEqual([])
})

test('2D multi-slice MR opens on the slices and shows the Limited 3D notice; polling stops when done', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const warning = 'Limited 3D: this series is not volumetric'
  const preview = {
    version: 1,
    stage: 'preview',
    modality: 'MR',
    volumes: { ct: 'ct.nii.gz', ct_render: 'ct_render.nii.gz' },
    intake: { modality: 'MR', mr_classification: { classification: '2d_multislice' }, display_window_hints: HINTS },
    study: { study_date: null, series_description: 'Uploaded MR', study_hash: JOB.slice(0, 12) },
  }
  const running = { state: 'running', step: 'preview_ready', preview: { ready: true, file: 'preview.json', url: `/results/${JOB}/` } }
  const state = await stubMr(page, { status: running, preview, manifest: mrManifest('2d_multislice', [warning]), volume: MULTISLICE })

  await expect(page.getByRole('tab', { name: 'Slices', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('slice-canvas').locator('canvas')).toBeVisible()
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('model-none')).toContainText('No 3D model for this scan type')
  await page.getByRole('tab', { name: 'Slices', exact: true }).click()

  state.status = { state: 'done', step: 'done' }
  const notice = page.locator('.slice-view').getByTestId('scan-warnings')
  await expect(notice).toHaveText(warning, { timeout: 30_000 })
  await expect(page.getByRole('tab', { name: 'Slices', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Loading slices…')).toBeHidden({ timeout: 60_000 })
  await page.waitForTimeout(1000)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await shot(page, 'mr_2d_slices_notice')

  // the job is done: no more polling
  const polls = state.jobPolls
  await page.waitForTimeout(6000)
  expect(state.jobPolls).toBe(polls)

  await page.getByRole('tab', { name: '3D volume' }).click()
  await expect(page.locator('.volume-view').getByTestId('scan-warnings')).toHaveText(warning)
  await volumeReady(page)
  await expect(page.locator('.volume-view').getByRole('button', { name: 'Bone' })).toHaveCount(0)
  expect(await allText(page)).not.toMatch(/\bHU\b|Hounsfield/)
  expect(errors).toEqual([])
})

test('CT preview then complete result is unchanged', async ({ page }) => {
  // same flow as preview.spec.ts, using the public Visible Human demo in public/demo
  const DEMO = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton')
  const manifest = { ...JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8')), stage: 'complete', modality: 'CT', volumes: { ct: 'ct.nii.gz', labels: 'labels.nii.gz' } }
  const preview = { version: 1, stage: 'preview', modality: 'CT', volumes: { ct: 'ct.nii.gz' }, study: { study_date: null, series_description: 'Uploaded CT', study_hash: JOB.slice(0, 12) } }
  const running = { state: 'running', step: 'segmenting', preview: { ready: true, file: 'preview.json', url: `/results/${JOB}/` } }
  const state = { status: running as Record<string, unknown> }
  const files: Record<string, string> = { 'ct.nii.gz': 'ct_preview.nii.gz', 'labels.nii.gz': 'labels_preview.nii.gz', 'combined_web.glb': 'combined_web.glb' }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: state.status }))
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'preview.json') return r.fulfill({ json: preview })
    if (name === 'manifest.json') return state.status.state === 'done' ? r.fulfill({ json: manifest }) : r.fulfill({ status: 404, body: '' })
    if (files[name]) return r.fulfill({ path: path.join(DEMO, files[name]) })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  await volumeReady(page)
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.volume-view').getByRole('button', { name: 'Bone' })).toBeVisible()
  await expect(page.locator('.volume-view').getByRole('button', { name: 'Soft tissue' })).toBeVisible()
  await expect(page.getByTestId('scan-warnings')).toHaveCount(0)
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('model-pending')).toContainText('3D bone model processing…')
  await expect(page.getByTestId('model-none')).toHaveCount(0)
  await page.getByRole('tab', { name: 'CT slices' }).click()
  const contrast = page.locator('.slice-view').getByRole('combobox', { name: 'Contrast' })
  await expect(contrast).toHaveValue('soft')
  await expect(contrast.locator('option')).toHaveText(['Soft tissue', 'Bone', 'Lung', 'Vessels', 'Metal / hardware'])

  state.status = { ...running, state: 'done', step: 'done' }
  await expect(page.getByTestId('model-pending')).toHaveCount(0, { timeout: 30_000 })
  await expect(page.getByText(/143 of 143 shown/)).toBeVisible()
  await expect(page.getByRole('tab', { name: 'CT slices' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('tab', { name: '3D model' }).click()
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  await expect(page.getByRole('button', { name: 'Downloads' })).toBeEnabled()
})

test('upload page sends the CT / MRI choice for NIfTI files only', async ({ page }) => {
  const created: string[] = []
  await page.route('**/api/jobs?**', (r) => {
    created.push(new URL(r.request().url()).search)
    return r.fulfill({ json: { job: JOB } })
  })
  await page.route(`**/api/jobs/${JOB}/**`, (r) => r.fulfill({ json: {} }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'running', step: 'reading' } }))
  await page.goto('./')
  await acceptNotice(page)
  await expect(page.getByRole('radio', { name: 'CT' })).toBeChecked()
  await page.getByRole('radio', { name: 'MRI' }).check()
  await shot(page, 'upload_modality')
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'synthetic.nii.gz', mimeType: 'application/gzip', buffer: MULTISLICE })
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(created).toHaveLength(1)
  expect(new URLSearchParams(created[0]).get('modality')).toBe('MR')

  // a DICOM ZIP carries its own modality: no hint
  await page.goto('./')
  await acceptNotice(page)
  await page.getByRole('radio', { name: 'MRI' }).check()
  const chooser2 = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser2).setFiles({ name: 'scan.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\u0005\u0006' + '\0'.repeat(18), 'latin1') })
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(created).toHaveLength(2)
  expect(new URLSearchParams(created[1]).get('modality')).toBeNull()
})
