import { expect, test, type Page, type Route } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ANN-84: a volumetric MRI series gets a 3D model (TotalSegmentator total_mr). The model view works for an MR
// manifest with MR wording (no "bone model", no HU presets or HU wording); an MR series whose segmentation did not
// finish falls back to the volume-only result with its notice. The job API and result folder are stubbed: the
// meshes are the public Visible Human demo in public/demo (stand-in geometry), the MR volume is synthetic.

const JOB = 'abcdef0123456789abcdef02'
const DEMO = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton')
const OUT = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'ct_platform', 'results', 'img')
const SHOTS = !!process.env.SCREENSHOTS

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

/** A gzipped NIfTI-1 int16 volume with a bright ellipsoid on a dim background (no patient data). */
function syntheticNifti(n: number): Buffer {
  const hdr = Buffer.alloc(352)
  hdr.writeInt32LE(348, 0)
  ;[3, n, n, n, 1, 1, 1, 1].forEach((v, i) => hdr.writeInt16LE(v, 40 + i * 2))
  hdr.writeInt16LE(4, 70)
  hdr.writeInt16LE(16, 72)
  ;[1, 1, 1, 1, 1, 1, 1, 1].forEach((v, i) => hdr.writeFloatLE(v, 76 + i * 4))
  hdr.writeFloatLE(352, 108)
  hdr.writeFloatLE(1, 112)
  hdr.writeUInt8(2, 123)
  hdr.writeInt16LE(1, 254)
  const o = -(n - 1) / 2
  ;[1, 0, 0, o].forEach((v, i) => hdr.writeFloatLE(v, 280 + i * 4))
  ;[0, 1, 0, o].forEach((v, i) => hdr.writeFloatLE(v, 296 + i * 4))
  ;[0, 0, 1, o].forEach((v, i) => hdr.writeFloatLE(v, 312 + i * 4))
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(n * n * n * 2)
  let k = 0
  for (let z = 0; z < n; z++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const r = Math.hypot((x - n / 2) / (n * 0.4), (y - n / 2) / (n * 0.35), (z - n / 2) / (n * 0.4))
        data.writeInt16LE(r < 1 ? 300 + Math.round(500 * (1 - r)) : 20, 2 * k++)
      }
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

const VOLUME = syntheticNifti(48)
const HINTS = { method: 'percentile p1-p99', low: 40, high: 800, centre: 420, width: 760 }
const CLASSIFICATION = { classification: 'volumetric', rule: 'synthetic', measured: {} }
const STUDY = { study_date: null, series_description: 'Uploaded MR', study_hash: JOB.slice(0, 12) }
const NOTICE_FAILED = 'No 3D model: automatic MRI segmentation did not finish for this scan. The scan is shown as a 3D volume and as slices.'

const demo = JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8'))
const MR_MODEL = {
  version: 1,
  units: demo.units,
  axes: demo.axes,
  lps_to_gltf: demo.lps_to_gltf,
  generator: 'emgmirror.ctmesh test',
  structures: demo.structures,
  combined: demo.combined,
  kind: 'model',
  stage: 'complete',
  modality: 'MR',
  classification: CLASSIFICATION,
  display_window_hints: HINTS,
  intensity_units: 'MR signal intensity (arbitrary scanner units)',
  volumes: { ct: 'ct.nii.gz', image: 'ct.nii.gz', ct_render: 'ct_render.nii.gz' },
  warnings: [],
  processing: {
    profile: 'minimal',
    planned_models: ['totalsegmentator:total_mr'],
    model_runs: [{ source: 'totalsegmentator:total_mr', status: 'ok', seconds: 60 }, { source: 'totalsegmentator:body_mr', status: 'ok', seconds: 20 }],
    warnings: [],
    partial: false,
    partial_reasons: [],
  },
  study: STUDY,
}
const MR_FALLBACK = {
  version: 1,
  units: 'm',
  axes: 'LPS',
  lps_to_gltf: demo.lps_to_gltf,
  kind: 'volume_only',
  modality: 'MR',
  classification: CLASSIFICATION,
  display_window_hints: HINTS,
  intensity_units: 'MR signal intensity (arbitrary scanner units)',
  structures: [],
  volumes: { ct: 'ct.nii.gz', image: 'ct.nii.gz' },
  warnings: [NOTICE_FAILED],
  processing: { segmentation: 'failed', meshing: 'skipped', reason: 'MR segmentation or meshing did not finish.', warnings: [NOTICE_FAILED], mr_model: { status: 'failed', error_class: 'internal' } },
  study: STUDY,
}
const PREVIEW = {
  version: 1,
  stage: 'preview',
  modality: 'MR',
  model_planned: true,
  volumes: { ct: 'ct.nii.gz', ct_render: 'ct_render.nii.gz' },
  intake: { modality: 'MR', mr_classification: CLASSIFICATION, display_window_hints: HINTS },
  warnings: [],
  study: STUDY,
}

async function stub(page: Page, manifest: object) {
  const state = { status: { state: 'running', step: 'segmenting', preview: { ready: true, file: 'preview.json', url: `/results/${JOB}/` } } as Record<string, unknown> }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: state.status }))
  await page.route((url) => url.pathname.startsWith('/r/'), (r: Route) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'preview.json') return r.fulfill({ json: PREVIEW })
    if (name === 'manifest.json') return state.status.state === 'done' ? r.fulfill({ json: manifest }) : r.fulfill({ status: 404, body: '' })
    if (name === 'ct.nii.gz' || name === 'ct_render.nii.gz') return r.fulfill({ body: VOLUME, contentType: 'application/octet-stream' })
    if (name === 'combined_web.glb') return r.fulfill({ path: path.join(DEMO, 'combined_web.glb') })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  return state
}

async function allText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const attrs = [...document.querySelectorAll('[title],[aria-label],[aria-valuetext]')].flatMap((e) =>
      ['title', 'aria-label', 'aria-valuetext'].map((a) => e.getAttribute(a) ?? ''),
    )
    return [document.body.innerText, document.body.textContent ?? '', ...attrs].join('\n')
  })
}

const volumeReady = (page: Page) => page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })

test('volumetric MR: preview, then the 3D model with MR wording and no HU', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const state = await stub(page, MR_MODEL)
  await volumeReady(page)
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.volume-view').getByRole('button', { name: 'Bone' })).toHaveCount(0)

  // while total_mr runs: a model is on its way (not "no model for this scan type", not a bone model)
  await page.getByRole('tab', { name: '3D model' }).click()
  const pending = page.getByTestId('model-pending')
  await expect(pending).toContainText('3D model processing…')
  await expect(pending).toContainText('Finding organs, bones and muscles')
  await expect(pending).not.toContainText('bone model')
  await expect(page.getByTestId('model-none')).toHaveCount(0)

  state.status = { state: 'done', step: 'done', mr_model: { built: true, structures: demo.structures.length } }
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 90_000 })
  await expect(page.getByTestId('model-pending')).toHaveCount(0)
  await expect(page.getByTestId('model-none')).toHaveCount(0)
  await expect(page.getByTestId('mr-model-badge')).toHaveText('Built from an MRI scan')
  await expect(page.getByTestId('mr-model-note')).toContainText('MRI models find fewer structures than CT models')
  await expect(page.getByText(new RegExp(`${demo.structures.length} of ${demo.structures.length} shown`))).toBeVisible()
  await expect(page.getByRole('button', { name: 'Downloads' })).toBeEnabled()
  await expect(page.getByTestId('notice')).toContainText('generated automatically from an MRI scan')
  if (SHOTS) {
    await page.waitForTimeout(2500)
    await page.screenshot({ path: path.join(OUT, 'ANN-84_mr_model_mocked.png') })
  }

  // slices: MR tab name and data-driven contrast only
  await page.getByRole('tab', { name: 'Slices', exact: true }).click()
  await expect(page.getByText('Loading slices…')).toBeHidden({ timeout: 60_000 })
  const contrast = page.locator('.slice-view').getByRole('combobox', { name: 'Contrast' })
  await expect(contrast).toHaveValue('auto')
  await expect(contrast.locator('option')).toHaveText(['Scan default'])

  const text = await allText(page)
  expect(text).not.toMatch(/\bHU\b|Hounsfield/)
  expect(text).not.toMatch(/CT slices|bone model|from a CT scan/)
  expect(errors).toEqual([])
})

test('volumetric MR whose segmentation did not finish: volume-only result with its notice', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const state = await stub(page, MR_FALLBACK)
  await volumeReady(page)
  state.status = { state: 'done', step: 'done', mr_model: { built: false, status: 'failed', error_class: 'internal' } }
  await expect(page.locator('.volume-view').getByTestId('scan-warnings')).toHaveText(NOTICE_FAILED, { timeout: 30_000 })
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('model-none')).toContainText('No 3D model for this scan type')
  await expect(page.getByTestId('model-pending')).toHaveCount(0)
  await expect(page.getByTestId('mr-model-badge')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(await allText(page)).not.toMatch(/\bHU\b|Hounsfield/)
  expect(errors).toEqual([])
})
