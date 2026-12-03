import { expect, test, type Locator, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ANN-26: Metal / hardware presets in the slice and volume views, whole-volume framing of the 3D volume for every
// view direction, and footer wording that follows where the 3D shapes come from.
// Uses the public Visible Human demo in public/demo and a tall synthetic CT generated here (no patient data).

const DEMO = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton')
const SHOTS = path.join(import.meta.dirname, '..', 'test-results', 'ann-26')
const JOB = 'fedcba9876543210fedcba98'

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

interface Frame {
  scale: number
  fit: number
  tile: [number, number, number, number]
  extentsMm: [number[], number[]]
  corners: ([number, number] | null)[]
  azimuth: number
  elevation: number
  calMin: number
  calMax: number
  colormap: string
}

const frame = (page: Page) => page.evaluate(() => (window as unknown as { __ctvVolumeFrame?: () => unknown }).__ctvVolumeFrame?.() ?? null) as Promise<Frame | null>
const sliceWindow = (page: Page) =>
  page.evaluate(() => (window as unknown as { __ctvSliceWindow?: () => unknown }).__ctvSliceWindow?.() ?? null) as Promise<{ calMin: number; calMax: number; url: string } | null>
const volumeReady = (page: Page) => page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })

/** Every corner of the volume's bounding box projects inside the render tile. */
function cornersInside(f: Frame) {
  const [l, t, w, h] = f.tile
  return f.corners.every((c) => !!c && c[0] >= l - 0.5 && c[0] <= l + w + 0.5 && c[1] >= t - 0.5 && c[1] <= t + h + 0.5)
}

/** Count of rendered (non-background) pixels per row of the render tile, over its middle half of columns. */
async function rowCoverage(page: Page, canvas: Locator, f: Frame): Promise<number[]> {
  const png = (await canvas.screenshot()).toString('base64')
  return page.evaluate(
    async ({ png, tile }) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
      const c = new OffscreenCanvas(img.width, img.height)
      const ctx = c.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const el = document.querySelector('[data-testid="volume-render"]') as HTMLCanvasElement
      const k = img.width / el.width // backing-store pixels to screenshot pixels
      const [l, t, w, h] = tile.map((v) => Math.round(v * k))
      const d = ctx.getImageData(l, t, w, h).data
      const rows: number[] = []
      for (let y = 0; y < h; y++) {
        let n = 0
        for (let x = Math.floor(w / 4); x < Math.ceil((3 * w) / 4); x++) {
          const i = (y * w + x) * 4
          if (Math.max(d[i], d[i + 1], d[i + 2]) > 70) n++
        }
        rows.push(n)
      }
      return rows
    },
    { png, tile: f.tile },
  )
}

/** A gzipped NIfTI-1 CT (int16 HU, RAS sform): a tall solid column, 50 x 40 x 1800 mm, with a dense rod inside. */
function tallCt(): Buffer {
  const [nx, ny, nz] = [20, 16, 120]
  const spacing = [2.5, 2.5, 15]
  const hdr = Buffer.alloc(352)
  hdr.writeInt32LE(348, 0)
  ;[3, nx, ny, nz, 1, 1, 1, 1].forEach((v, i) => hdr.writeInt16LE(v, 40 + i * 2))
  hdr.writeInt16LE(4, 70) // DT_INT16
  hdr.writeInt16LE(16, 72)
  ;[1, ...spacing, 1, 1, 1, 1].forEach((v, i) => hdr.writeFloatLE(v, 76 + i * 4))
  hdr.writeFloatLE(352, 108)
  hdr.writeFloatLE(1, 112)
  hdr.writeUInt8(2, 123) // mm
  hdr.writeInt16LE(1, 254) // sform_code
  const origin = [nx, ny, nz].map((n, i) => (-(n - 1) * spacing[i]) / 2)
  ;[spacing[0], 0, 0, origin[0]].forEach((v, i) => hdr.writeFloatLE(v, 280 + i * 4))
  ;[0, spacing[1], 0, origin[1]].forEach((v, i) => hdr.writeFloatLE(v, 296 + i * 4))
  ;[0, 0, spacing[2], origin[2]].forEach((v, i) => hdr.writeFloatLE(v, 312 + i * 4))
  hdr.write('n+1\0', 344, 'latin1')
  const data = Buffer.alloc(nx * ny * nz * 2)
  let k = 0
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const rod = Math.hypot(x - nx / 2, y - ny / 2) < 3 && z > 10 && z < nz - 10
        data.writeInt16LE(rod ? 3000 : 1200, 2 * k++)
      }
  return zlib.gzipSync(Buffer.concat([hdr, data]))
}

const running = { state: 'running', step: 'segmenting', preview: { ready: true, file: 'preview.json', url: `/results/${JOB}/`, seconds: 2 } }
const previewDoc = { version: 1, stage: 'preview', modality: 'CT', volumes: { ct: 'ct.nii.gz' }, study: { study_date: null, series_description: 'Uploaded CT', study_hash: JOB.slice(0, 12) } }

/** Stub an upload job whose result folder serves `files` (name -> body or demo file path). */
async function stubJob(page: Page, status: Record<string, unknown>, files: Record<string, Buffer | string>, manifest?: object) {
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: status }))
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    if (name === 'preview.json') return r.fulfill({ json: previewDoc })
    if (name === 'manifest.json') return manifest && status.state === 'done' ? r.fulfill({ json: manifest }) : r.fulfill({ status: 404, body: '' })
    const f = files[name]
    if (typeof f === 'string') return r.fulfill({ path: f })
    if (f) return r.fulfill({ body: f, contentType: 'application/octet-stream' })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
}

test('tall volume: default framing fits the whole scan for every view direction', async ({ page }) => {
  await stubJob(page, running, { 'ct.nii.gz': tallCt() })
  await volumeReady(page)
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  const canvas = page.getByTestId('volume-render')
  // wait until the fit has run against the drawn render tile
  await expect.poll(async () => (await frame(page))?.corners.every(Boolean) ?? false).toBe(true)
  let f = (await frame(page))!
  // 1800 mm tall: NiiVue's default zoom (1) would cut the top and bottom; the fit zooms out
  expect(f.scale).toBeLessThan(1)
  expect(f.scale).toBeCloseTo(f.fit, 6)

  for (const view of ['Anterior', 'Posterior', 'Left', 'Right', 'Superior', 'Inferior']) {
    await page.locator('.volume-view').getByRole('button', { name: `View from ${view.toLowerCase()}`, exact: false }).click()
    await expect.poll(async () => {
      const g = await frame(page)
      return !!g && cornersInside(g)
    }, { message: `all corners inside for ${view}` }).toBe(true)
    f = (await frame(page))!
    if (view === 'Superior' || view === 'Inferior') continue
    // seen from the side the column spans most of the tile height but stops short of the top and bottom edge
    const ys = f.corners.map((c) => c![1])
    const span = (Math.max(...ys) - Math.min(...ys)) / f.tile[3]
    expect(span, `vertical span for ${view}`).toBeGreaterThan(0.85)
    expect(span, `vertical span for ${view}`).toBeLessThan(1)
    await page.waitForTimeout(300)
    const rows = await rowCoverage(page, canvas, f)
    const h = rows.length
    const band = (a: number, b: number) => rows.slice(Math.floor(a * h), Math.ceil(b * h)).some((n) => n > 0)
    expect(band(0, 0.012), `top edge empty (${view})`).toBe(false)
    expect(band(0.988, 1), `bottom edge empty (${view})`).toBe(false)
    expect(band(0.015, 0.09), `top of the scan rendered (${view})`).toBe(true)
    expect(band(0.91, 0.985), `bottom of the scan rendered (${view})`).toBe(true)
  }

  // zooming in and Reset returns to the fitted framing
  await page.locator('.volume-view').getByRole('button', { name: 'Zoom in' }).click()
  await expect.poll(async () => (await frame(page))!.scale).toBeGreaterThan(f.fit * 1.2)
  await page.locator('.volume-view').getByRole('button', { name: 'Reset' }).click()
  await expect.poll(async () => (await frame(page))!.scale).toBeCloseTo(f.fit, 6)
  await expect.poll(async () => cornersInside((await frame(page))!)).toBe(true)
})

test('metal / hardware preset in the slice and volume views (tall synthetic CT)', async ({ page }) => {
  await stubJob(page, running, { 'ct.nii.gz': tallCt() })
  await volumeReady(page)
  const metal = page.locator('.volume-view').getByRole('button', { name: 'Metal / hardware' })
  await expect(metal).toBeVisible()
  await metal.click()
  await expect(metal).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(async () => {
    const f = await frame(page)
    return f && [f.calMin, f.calMax, f.colormap]
  }).toEqual([2000, 3200, 'ctv_metal'])

  await page.getByRole('tab', { name: 'CT slices' }).click()
  const contrast = page.locator('.slice-view').getByRole('combobox', { name: 'Contrast' })
  await expect(contrast.locator('option')).toHaveText(['Soft tissue', 'Bone', 'Lung', 'Vessels', 'Metal / hardware'])
  await expect.poll(() => sliceWindow(page)).not.toBeNull()
  await contrast.selectOption('metal')
  // W 4000 / L 1000
  await expect.poll(async () => {
    const w = await sliceWindow(page)
    return w && [w.calMin, w.calMax]
  }).toEqual([-1000, 3000])
})

test('demo: metal preset in both views, whole skeleton framed, reference-data footer', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('./?result=demo/whole-skeleton/')
  const notice = page.getByTestId('notice')
  await expect(notice).toHaveAttribute('data-source', 'reference', { timeout: 60_000 })
  await expect(notice).toContainText('public reference dataset')
  await expect(notice).toContainText("not from this app's automatic segmentation of an uploaded scan")
  await expect(notice).not.toContainText('generated automatically')

  await page.getByRole('tab', { name: '3D volume' }).click()
  await volumeReady(page)
  await expect.poll(async () => {
    const f = await frame(page)
    return !!f && f.corners.every(Boolean) && cornersInside(f)
  }).toBe(true)
  const f = (await frame(page))!
  expect(f.scale).toBeLessThan(1) // whole-body scan: zoomed out from NiiVue's default
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(1500)
  await page.screenshot({ path: path.join(SHOTS, 'demo_volume_default.png') })
  const rows = await rowCoverage(page, page.getByTestId('volume-render'), f)
  const h = rows.length
  expect(rows.slice(0, Math.ceil(0.012 * h)).some((n) => n > 0), 'top edge empty').toBe(false)
  expect(rows.slice(Math.floor(0.988 * h)).some((n) => n > 0), 'bottom edge empty').toBe(false)

  await page.locator('.volume-view').getByRole('button', { name: 'Metal / hardware' }).click()
  await expect.poll(async () => {
    const g = await frame(page)
    return g && [g.calMin, g.calMax]
  }).toEqual([2000, 3200])
  const metalNote = page.getByTestId('volume-metal-note')
  await expect(metalNote).toBeVisible()
  // an empty render must not read as "no metal": the thresholded display copy can miss thin hardware
  await expect(metalNote).toContainText('does not mean there is no metal or implant')
  await expect(metalNote).toContainText('check the CT slices')
  await expect(metalNote).not.toContainText(/stays empty when/i)
  await page.waitForTimeout(1500)
  await page.screenshot({ path: path.join(SHOTS, 'demo_volume_metal.png') })

  await page.getByRole('tab', { name: 'CT slices' }).click()
  await expect(page.getByText('Loading CT slices…')).toBeHidden({ timeout: 60_000 })
  await expect.poll(() => sliceWindow(page)).not.toBeNull()
  // the demo ships only the display copy; the slices keep using what the manifest lists (ct_preview here)
  expect((await sliceWindow(page))!.url).toMatch(/ct_preview\.nii\.gz$/)
  await page.waitForTimeout(1000)
  await page.screenshot({ path: path.join(SHOTS, 'demo_slices_default.png') })
  await page.locator('.slice-view').getByRole('combobox', { name: 'Contrast' }).selectOption('metal')
  await expect.poll(async () => {
    const w = await sliceWindow(page)
    return w && [w.calMin, w.calMax]
  }).toEqual([-1000, 3000])
  await page.waitForTimeout(1000)
  await page.screenshot({ path: path.join(SHOTS, 'demo_slices_metal.png') })
  expect(errors).toEqual([])
})

test('footer wording follows the mesh source: upload preview and pipeline result', async ({ page }) => {
  const demo = JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8'))
  // a result as the S2 mesher writes it: generator set, no reference dataset
  const { source: _source, ...rest } = demo
  void _source
  const pipeline = { ...rest, generator: 'emgmirror.ctmesh 0.1.0', stage: 'complete', volumes: { ct: 'ct.nii.gz' } }
  const status: Record<string, unknown> = { ...running }
  await stubJob(page, status, { 'ct.nii.gz': path.join(DEMO, 'ct_preview.nii.gz'), 'combined_web.glb': path.join(DEMO, 'combined_web.glb') }, pipeline)
  const notice = page.getByTestId('notice')
  // preview of an upload: our processing will build the shapes
  await expect(notice).toHaveAttribute('data-source', 'pipeline', { timeout: 60_000 })
  await expect(notice).toContainText('generated automatically from a CT scan')
  status.state = 'done'
  status.step = 'done'
  await expect(page.getByText(/143 of 143 shown/)).toBeVisible({ timeout: 60_000 })
  await expect(notice).toHaveAttribute('data-source', 'pipeline')
  await expect(notice).toContainText('generated automatically from a CT scan')
  await expect(notice).not.toContainText('reference dataset')
})
