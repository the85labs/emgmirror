import { expect, test, type Page, type Route } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { axe, manifestFor, syntheticPng, VOCABULARY } from './xray_helpers'
import { noHorizontalScroll } from './helpers'

// ANN-82 (DW-1): the case library is the home screen of a signed-in user. GET /api/cases and PATCH /api/cases/{job}
// are stubbed with the server's response shape (emgmirror.ctapp.cases.public); the result folders are synthetic.
// tests/e2e_upload.spec.ts and tests/xray_e2e.spec.ts reach the library on the real server.

const SHOTS = path.join(import.meta.dirname, '..', 'test-results', 'ann-82')
const CT = 'aaaaaaaaaaaaaaaaaaaaaa01'
const MR = 'aaaaaaaaaaaaaaaaaaaaaa02'
const XR = 'aaaaaaaaaaaaaaaaaaaaaa03'
const RUN = 'aaaaaaaaaaaaaaaaaaaaaa04'
const FAIL = 'aaaaaaaaaaaaaaaaaaaaaa05'

test.use({ serviceWorkers: 'block' })

type CaseDoc = Record<string, unknown>
function kase(job: string, o: CaseDoc): CaseDoc {
  return {
    job, created: '2026-12-01T09:00:00+00:00', updated: null, modality: 'CT', kind: 'mesh', region: null, region_source: null,
    regions: [], state: 'done', step: 'done', progress: 1, preview_ready: true, error_class: null, label: null, last_view: null,
    thumbnail: `/results/${job}/thumb.png`, shared: false, ...o,
  }
}

const CASES: CaseDoc[] = [
  kase(RUN, { created: '2026-12-10T08:00:00+00:00', state: 'running', step: 'segmenting', progress: 0.5, label: 'Pelvis follow-up' }),
  kase(XR, { created: '2026-12-09T08:00:00+00:00', modality: 'XR', kind: 'xray_2d', region: 'Knee, left', region_source: 'confirmed', last_view: 'xray:xray' }),
  kase(MR, { created: '2026-12-08T08:00:00+00:00', modality: 'MR', kind: 'volume_only', last_view: 'slices', label: 'Shoulder MRI' }),
  kase(CT, { created: '2026-12-07T08:00:00+00:00', region: 'Lower limb, Pelvis', regions: ['Lower limb', 'Pelvis'], region_source: 'detected', label: 'Teaching case knee' }),
  kase(FAIL, { created: '2026-12-06T08:00:00+00:00', state: 'failed', step: 'reading', progress: 0.15, error_class: 'input_refused', thumbnail: null }),
]

/** A gzipped NIfTI-1 volume (int16) with a bright ellipsoid: enough for the volume and slice views. */
function nifti(n = 40): Buffer {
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
  ;[1, 0, 0, -n / 2].forEach((v, i) => hdr.writeFloatLE(v, 280 + i * 4))
  ;[0, 1, 0, -n / 2].forEach((v, i) => hdr.writeFloatLE(v, 296 + i * 4))
  ;[0, 0, 1, -n / 2].forEach((v, i) => hdr.writeFloatLE(v, 312 + i * 4))
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(n * n * n * 2)
  let k = 0
  for (let z = 0; z < n; z++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const r = Math.hypot((x - n / 2) / (n * 0.4), (y - n / 2) / (n * 0.3), (z - n / 2) / (n * 0.4))
        data.writeInt16LE(r < 1 ? 300 + Math.round(500 * (1 - r)) : 20, 2 * k++)
      }
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

const MR_MANIFEST = {
  version: 1, units: 'm', axes: 'LPS', lps_to_gltf: [[-1, 0, 0, 0], [0, 0, 1, 0], [0, 1, 0, 0], [0, 0, 0, 1]], kind: 'volume_only', modality: 'MR',
  classification: { classification: 'volumetric', rule: 'synthetic', measured: {} },
  display_window_hints: { method: 'percentile p1-p99', low: 20, high: 800, centre: 410, width: 780 },
  intensity_units: 'MR signal intensity (arbitrary scanner units; not HU)', structures: [], volumes: { ct: 'ct.nii.gz', image: 'ct.nii.gz' }, warnings: [],
  processing: { segmentation: 'skipped', meshing: 'skipped' }, study: { study_date: null, series_description: 'Uploaded MR', study_hash: 'x' },
}
const XR_MANIFEST = (() => {
  const m = manifestFor({ md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' } }, { region: 'knee', view: 'AP', side: 'L' }) as Record<string, any>
  m.xray.confirmed = { region: 'knee', view: 'AP', side: 'L', flipped: false, by: 'file_confirmed', at: '2026-12-09T08:05:00Z' }
  return m
})()
const THUMB = syntheticPng(120, 90)
const VOLUME = nifti()

interface Stub {
  patches: { job: string; body: Record<string, unknown> }[]
  cases: CaseDoc[]
}

async function stubLibrary(page: Page, cases: CaseDoc[] = CASES): Promise<Stub> {
  const stub: Stub = { patches: [], cases: cases.map((c) => ({ ...c })) }
  await page.route('**/api/cases', (r) => r.fulfill({ json: { cases: stub.cases } }))
  await page.route('**/api/cases/*', (r: Route) => {
    const job = new URL(r.request().url()).pathname.split('/').pop()!
    const body = r.request().postDataJSON() as Record<string, unknown>
    stub.patches.push({ job, body })
    const c = stub.cases.find((x) => x.job === job)
    if (!c) return r.fulfill({ status: 404, json: { detail: 'not found' } })
    Object.assign(c, 'label' in body ? { label: body.label || null } : {}, 'last_view' in body ? { last_view: body.last_view } : {})
    return r.fulfill({ json: c })
  })
  await page.route('**/results/*/thumb.png', (r) => r.fulfill({ body: THUMB, contentType: 'image/png' }))
  await page.route(`**/api/jobs/${MR}`, (r) => r.fulfill({ json: { state: 'done', step: 'done' } }))
  await page.route(`**/api/jobs/${XR}`, (r) => r.fulfill({ json: { state: 'done', step: 'done' } }))
  await page.route('**/api/xray/regions', (r) => r.fulfill({ json: VOCABULARY }))
  await page.route(`**/results/${MR}/**`, (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'thumb.png') return r.fulfill({ body: THUMB, contentType: 'image/png' })
    if (name === 'manifest.json') return r.fulfill({ json: MR_MANIFEST })
    if (name === 'ct.nii.gz') return r.fulfill({ body: VOLUME, contentType: 'application/octet-stream' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.route(`**/results/${XR}/**`, (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'thumb.png') return r.fulfill({ body: THUMB, contentType: 'image/png' })
    if (name === 'manifest.json') return r.fulfill({ json: XR_MANIFEST })
    if (name === 'xray.png') return r.fulfill({ body: syntheticPng(), contentType: 'image/png' })
    return r.fulfill({ status: 404, body: '' })
  })
  return stub
}

async function shot(page: Page, name: string) {
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: true })
}

const cards = (page: Page) => page.getByTestId('case-card')

test('signed in: My cases is the home screen, newest first, with type, body area, date and status', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.setViewportSize({ width: 1280, height: 860 })
  await stubLibrary(page)
  const t0 = Date.now()
  await page.goto('./')
  await expect(page.getByRole('heading', { name: 'My cases' })).toBeVisible()
  await expect(cards(page)).toHaveCount(5)
  console.log(`library visible ${Date.now() - t0} ms after navigation`)
  await expect(page.getByTestId('consent-gate')).toHaveCount(0) // the notice comes with New upload, not before the list
  expect(await cards(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-job')))).toEqual([RUN, XR, MR, CT, FAIL])
  const run = cards(page).nth(0)
  await expect(run).toContainText('Pelvis follow-up')
  await expect(run).toContainText('Finding structures')
  await expect(run.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
  await expect(cards(page).nth(1)).toContainText('X-ray')
  await expect(cards(page).nth(1)).toContainText('Knee, left')
  await expect(cards(page).nth(2)).toContainText('MRI')
  await expect(cards(page).nth(3)).toContainText('Lower limb, Pelvis')
  await expect(cards(page).nth(3)).toContainText('Ready')
  await expect(cards(page).nth(4)).toContainText('Did not finish')
  for (const i of [0, 1, 2, 3]) await expect(cards(page).nth(i).locator('img')).toHaveJSProperty('naturalWidth', 120)
  await expect(cards(page).nth(4).locator('img')).toHaveCount(0) // no thumbnail: a placeholder
  // one-tap open: each card is a link to the viewer with the case's last view
  await expect(cards(page).nth(2).locator('a.case-open')).toHaveAttribute('href', `/?result=%2Fresults%2F${MR}%2F&job=${MR}&view=slices`)
  await expect(page.getByRole('link', { name: 'Open the full-body skeletal CT reference' })).toHaveAttribute('href', '/?result=demo/whole-skeleton/')
  await shot(page, 'ANN-82_library_desktop.png')
  expect(await axe(page)).toEqual([])
  expect(errors).toEqual([])
})

test('search filters by name, type and body area; "/" focuses it; arrows and Enter open a case', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  await stubLibrary(page)
  await page.goto('./')
  await expect(cards(page)).toHaveCount(5)
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox', { name: 'Search cases' })
  await expect(search).toBeFocused()
  await search.fill('knee')
  await expect(cards(page)).toHaveCount(2) // the X-ray's body area and the CT's name
  await expect(page.locator('#case-count')).toHaveText('2 of 5 cases')
  await search.fill('mri')
  await expect(cards(page)).toHaveCount(1)
  await search.fill('pelvis ct')
  await expect(cards(page)).toHaveCount(2)
  await search.fill('nothing like this')
  await expect(page.getByText('No case matches')).toBeVisible()
  await search.press('Escape')
  await expect(cards(page)).toHaveCount(5)
  await search.press('ArrowDown')
  await expect(cards(page).nth(0).locator('a.case-open')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(cards(page).nth(2).locator('a.case-open')).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(cards(page).nth(1).locator('a.case-open')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await page.waitForURL(new RegExp(`job=${MR}&view=slices`))
})

test('opening a case restores its last view, and switching views is remembered', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  const stub = await stubLibrary(page)
  await page.goto('./')
  // MR case last shown on the slices: it reopens there (it would otherwise open on the 3D volume)
  await cards(page).filter({ hasText: 'Shoulder MRI' }).locator('a.case-open').click()
  await expect(page.getByRole('tab', { name: /Slices/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('slice-canvas').locator('canvas')).toBeVisible()
  expect(stub.patches).toEqual([]) // opening alone records nothing
  await page.getByRole('tab', { name: '3D volume' }).click()
  await expect.poll(() => stub.patches).toEqual([{ job: MR, body: { last_view: 'volume' } }])
  expect(new URL(page.url()).searchParams.get('view')).toBe('volume') // a reload keeps it too
  // back to My cases: the card now opens on the 3D volume
  await page.getByRole('link', { name: 'My cases' }).click()
  await expect(cards(page)).toHaveCount(5)
  await expect(cards(page).filter({ hasText: 'Shoulder MRI' }).locator('a.case-open')).toHaveAttribute('href', /view=volume$/)

  // X-ray case last shown as "X-ray only"
  await cards(page).filter({ hasText: 'Knee, left' }).locator('a.case-open').click()
  await expect(page.getByTestId('xray-viewer')).toHaveAttribute('data-mode', 'xray')
  await page.getByRole('radio', { name: 'Side by side' }).check({ force: true })
  await expect.poll(() => stub.patches.at(-1)).toEqual({ job: XR, body: { last_view: 'xray:side' } })
  await shot(page, 'ANN-82_xray_restored.png')
})

test('rename a case', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 })
  const stub = await stubLibrary(page)
  await page.goto('./')
  const ct = cards(page).filter({ hasText: 'Teaching case knee' })
  await ct.getByRole('button', { name: 'Rename Teaching case knee' }).click()
  const input = page.getByRole('textbox', { name: 'Name for this case' })
  await expect(input).toBeFocused()
  await input.fill('Knee, teaching set')
  await input.press('Enter')
  await expect(cards(page).nth(3)).toContainText('Knee, teaching set')
  expect(stub.patches).toEqual([{ job: CT, body: { label: 'Knee, teaching set' } }])
})

test('New upload goes through the notice (ANN-77) and back to My cases', async ({ page }) => {
  await stubLibrary(page)
  await page.goto('./')
  await page.getByRole('button', { name: 'New upload' }).click()
  await expect(page).toHaveURL(/\?upload=1$/)
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await expect(page.locator('input[type="file"]')).toHaveCount(0)
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'My cases' })).toBeVisible()
  await page.goto('./?upload=1')
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await page.getByRole('link', { name: 'My cases' }).click()
  await expect(cards(page)).toHaveCount(5)
})

test('no cases yet: an empty state with the upload button', async ({ page }) => {
  await stubLibrary(page, [])
  await page.goto('./')
  await expect(page.getByTestId('cases-empty')).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  await page.getByRole('button', { name: 'Upload a scan' }).click()
  await expect(page.getByTestId('consent-gate')).toBeVisible()
})

test('not signed in or no server: the home screen is the upload page, as before', async ({ page }) => {
  await page.route('**/api/cases', (r) => r.fulfill({ status: 401, json: { detail: 'Sign in to continue.' } }))
  await page.goto('./')
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await expect(page.getByRole('link', { name: 'My cases' })).toHaveCount(0)
})

test('phone layout: one case per row, no sideways scrolling, accessible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stubLibrary(page)
  await page.goto('./')
  await expect(cards(page)).toHaveCount(5)
  const boxes = await cards(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect))
  expect(new Set(boxes.map((b) => Math.round(b.left))).size).toBe(1)
  for (const b of boxes) expect(b.height).toBeLessThan(180) // compact rows, thumbnail on the left; ready 3D cases have a second row with "Explain to patient"
  const open = await cards(page).nth(0).locator('a.case-open').boundingBox()
  expect(open!.height).toBeGreaterThanOrEqual(44) // tap target
  await noHorizontalScroll(page)
  await shot(page, 'ANN-82_library_phone.png')
  expect(await axe(page)).toEqual([])
})

test('tablet layout: a grid of cases', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  await stubLibrary(page)
  await page.goto('./')
  await expect(cards(page)).toHaveCount(5)
  const lefts = await cards(page).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)))
  expect(new Set(lefts).size).toBeGreaterThanOrEqual(3)
  await noHorizontalScroll(page)
  await shot(page, 'ANN-82_library_tablet.png')
})
