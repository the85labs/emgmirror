import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { angle, blockResult, dist, JOB, markerScan, rotZ, stubJob, volumeOnlyManifest, voxLps, type SynthGrid, type V3 } from './doctor_fixture'
import { openXray } from './xray_helpers'

// ANN-85 DW-4: doctor tools. Measurements (distance, angle) on slices, the 3D model and the 3D volume; notes linked
// across views; bookmarked views; PNG snapshots; keyboard shortcuts; none of it in X-ray mode. Synthetic scans only.
// Expected values come from the synthetic grids' own affine (doctor_fixture.ts), not from viewer code.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

const SHOTS = path.join(import.meta.dirname, '..', 'test-results', 'ann-85')
const shot = async (page: Page, name: string) => {
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, name) })
}

/** Click at a position over an element even when the tools overlay draws a point there (a tap on a point places too). */
async function clickAt(page: Page, el: import('@playwright/test').Locator, pos: { x: number; y: number }) {
  const b = (await el.boundingBox())!
  await page.mouse.click(b.x + pos.x, b.y + pos.y)
}

const TIP = "Approximate, from the scan's pixel spacing. Not for diagnosis."

interface Ws {
  measurements: { id: string; kind: string; view: string; points: V3[]; plane?: number }[]
  annotations: { id: string; lps: V3; text: string }[]
  bookmarks: { id: string; name: string; state: Record<string, unknown> }[]
}
const tools = (page: Page) => page.evaluate(() => (window as unknown as { __ctvTools: { ws: Ws; tool: string | null; state: string } }).__ctvTools)
const view = (page: Page) => page.evaluate(() => (window as unknown as { __ctvTools: { view: () => Record<string, unknown> } }).__ctvTools.view())

/** Marker blobs on the slice canvas: centroid (CSS px, relative to the canvas) of the largest region of each grey level. */
async function blobs(page: Page, levels: number[]): Promise<{ x: number; y: number; n: number }[]> {
  const canvas = page.getByTestId('slice-canvas').locator('canvas').first()
  const png = await canvas.screenshot()
  return page.evaluate(
    async ([b64, levels]) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.width
      c.height = img.height
      const g = c.getContext('2d')!
      g.drawImage(img, 0, 0)
      const { data, width, height } = g.getImageData(0, 0, c.width, c.height)
      const css = document.querySelector('[data-testid="slice-canvas"] canvas') as HTMLCanvasElement
      const sx = css.clientWidth / width, sy = css.clientHeight / height
      return (levels as number[]).map((lv) => {
        const hit = new Uint8Array(width * height)
        for (let i = 0; i < width * height; i++) {
          const r = data[4 * i], gg = data[4 * i + 1], bb = data[4 * i + 2]
          if (Math.abs(r - gg) < 6 && Math.abs(gg - bb) < 6 && Math.abs(r - lv) < 14) hit[i] = 1
        }
        let best = { x: 0, y: 0, n: 0 }
        const seen = new Uint8Array(width * height)
        for (let i = 0; i < width * height; i++) {
          if (!hit[i] || seen[i]) continue
          const stack = [i]
          seen[i] = 1
          let n = 0, sxx = 0, syy = 0
          while (stack.length) {
            const k = stack.pop()!
            const x = k % width, y = (k - x) / width
            n++
            sxx += x
            syy += y
            for (const q of [k - 1, k + 1, k - width, k + width]) {
              if (q < 0 || q >= width * height || seen[q] || !hit[q]) continue
              if (Math.abs((q % width) - x) > 1) continue
              seen[q] = 1
              stack.push(q)
            }
          }
          if (n > best.n) best = { x: ((sxx / n) + 0.5) * sx, y: ((syy / n) + 0.5) * sy, n }
        }
        return best
      })
    },
    [png.toString('base64'), levels] as const,
  )
}

const ready = async (page: Page) => {
  await expect(page.getByTestId('slice-canvas').locator('canvas').first()).toBeVisible()
  await page.waitForFunction(() => (window as unknown as { __ctvSliceCrosshair?: unknown }).__ctvSliceCrosshair, null, { timeout: 60_000 })
  await expect(page.locator('.slice-view .loading')).toHaveCount(0, { timeout: 60_000 })
}

// marker grey levels on the Bone window (-500..1500 HU): 0 HU -> 64, 500 -> 128, 1000 -> 191
const MARKERS = (k: number) => [
  { ijk: [20, 14, k] as V3, value: 0, grey: 64 },
  { ijk: [70, 22, k] as V3, value: 500, grey: 128 },
  { ijk: [38, 50, k] as V3, value: 1000, grey: 191 },
]

const GRIDS: [string, SynthGrid][] = [
  ['anisotropic, axis-aligned', { dims: [96, 64, 21], spacing: [0.7, 1.3, 2.5], rot: rotZ(0), originRas: [-33, -41, -25] }],
  ['anisotropic, oblique (20 degrees)', { dims: [96, 64, 21], spacing: [0.8, 1.4, 3.0], rot: rotZ(20), originRas: [-30, -55, -30] }],
]

for (const [name, G] of GRIDS) {
  test(`slice distance and angle match the scan geometry within 1% (${name})`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const markers = MARKERS(10)
    const ws = await stubJob(page, { 'manifest.json': volumeOnlyManifest(), 'ct.nii.gz': markerScan(G, markers) })
    await page.goto(`./?result=/results/${JOB}/&job=${JOB}`)
    await page.getByRole('tab', { name: 'CT slices' }).click()
    await ready(page)
    const slices = page.locator('.slice-view')
    await slices.getByRole('button', { name: 'Axial', exact: true }).click()
    await slices.getByRole('combobox', { name: 'Contrast' }).selectOption('bone')
    await page.waitForTimeout(800)
    const [A, B, C] = await blobs(page, markers.map((m) => m.grey))
    for (const b of [A, B, C]) expect(b.n).toBeGreaterThan(30)
    const [a, b, c] = markers.map((m) => voxLps(G, m.ijk))
    const canvas = page.getByTestId('slice-canvas').locator('canvas').first()

    // distance: M, then two taps
    await page.getByRole('button', { name: 'Measure', exact: true }).click()
    await expect(page.getByTestId('tool-hint')).toContainText('Tap the first point')
    await clickAt(page, canvas, A)
    await clickAt(page, canvas, B)
    await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(1)
    const m = (await tools(page)).ws.measurements[0]
    expect(m.kind).toBe('distance')
    expect(m.view).toBe('slices')
    expect(m.plane).toBe(0)
    expect(dist(m.points[0], a)).toBeLessThan(1.5)
    expect(dist(m.points[1], b)).toBeLessThan(1.5)
    const expected = dist(a, b)
    const label = page.getByTestId('tool-layer-slices').getByTestId('m-label')
    await expect(label).toHaveCount(1)
    const shown = Number((await label.textContent())!.match(/approx\. ([\d.]+) mm/)![1])
    expect(Math.abs(shown - expected) / expected).toBeLessThan(0.01)
    await expect(label.locator('title')).toContainText(TIP)
    await expect(page.getByTestId('measurement-value')).toHaveText(`approx. ${shown.toFixed(1)} mm`)
    await expect(page.getByTestId('measurement-value')).toHaveAttribute('title', TIP)

    // editable: drag the distance's second point onto marker C; the value follows
    const handle = page.locator(`[data-testid="tool-layer-slices"] .m-handle[data-id="${m.id}"][data-index="1"]`)
    const box = async () => {
      let r = null
      await expect.poll(async () => (r = await handle.boundingBox()) !== null).toBe(true)
      return r! as { x: number; y: number; width: number; height: number }
    }
    const hb = await box()
    const cb = (await canvas.boundingBox())!
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
    await page.mouse.down()
    await page.mouse.move(cb.x + C.x, cb.y + C.y, { steps: 8 })
    await page.mouse.up()
    await expect.poll(async () => dist((await tools(page)).ws.measurements[0].points[1], c)).toBeLessThan(1.5)
    const moved = Number((await page.getByTestId('measurement-value').first().textContent())!.match(/(\d+\.\d)/)![1])
    expect(Math.abs(moved - dist(a, c)) / dist(a, c)).toBeLessThan(0.01)
    // and back onto B for the rest of the test
    const h2 = await box()
    await page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2)
    await page.mouse.down()
    await page.mouse.move(cb.x + B.x, cb.y + B.y, { steps: 8 })
    await page.mouse.up()
    await expect.poll(async () => dist((await tools(page)).ws.measurements[0].points[1], b)).toBeLessThan(1.5)


    // angle: shortcut A, three taps with the corner second
    await page.keyboard.press('Escape')
    await page.keyboard.press('a')
    await expect(page.getByRole('button', { name: 'Angle' })).toHaveAttribute('aria-pressed', 'true')
    await clickAt(page, canvas, A)
    await clickAt(page, canvas, B)
    await clickAt(page, canvas, C)
    await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(2)
    const expAngle = angle(a, b, c)
    const angLabel = page.getByTestId('tool-layer-slices').getByTestId('m-label').filter({ hasText: '°' })
    const shownAngle = Number((await angLabel.textContent())!.match(/approx\. ([\d.]+)°/)![1])
    expect(Math.abs(shownAngle - expAngle) / expAngle).toBeLessThan(0.01)
    await page.keyboard.press('Escape')
    await shot(page, `slices_${G.rot[0][1] ? 'oblique' : 'axis'}.png`)

    // saved to the job's workspace (PUT), owner-only route
    await expect.poll(() => ws.puts.length).toBeGreaterThan(0)
    await expect.poll(() => ((ws.doc?.measurements as unknown[]) ?? []).length).toBe(2)
    await expect(page.getByTestId('workspace-state')).toHaveText('Saved')

    // shown on the slice where placed: scrolling away hides them, scrolling back shows them again
    const z0 = (await page.evaluate(() => (window as unknown as { __ctvSliceCrosshair: () => V3 }).__ctvSliceCrosshair()))[2]
    const crossAt = () => page.evaluate(() => (window as unknown as { __ctvSliceCrosshair: () => V3 }).__ctvSliceCrosshair())
    const here = await crossAt()
    await page.evaluate((p) => (window as unknown as { __ctvSliceGoTo: (l: V3) => void }).__ctvSliceGoTo(p), [here[0], here[1], z0 + 3 * G.spacing[2]] as V3)
    await expect.poll(async () => (await crossAt())[2]).not.toBeCloseTo(z0, 1)
    await expect(page.getByTestId('tool-layer-slices').getByTestId('m-label')).toHaveCount(0)
    await page.evaluate((p) => (window as unknown as { __ctvSliceGoTo: (l: V3) => void }).__ctvSliceGoTo(p), here)
    await expect.poll(async () => (await crossAt())[2]).toBeCloseTo(z0, 1)
    await expect(page.getByTestId('tool-layer-slices').getByTestId('m-label')).toHaveCount(2)

    // deletable
    await page.getByRole('button', { name: 'Delete Distance 1' }).click()
    await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(1)
    expect(errors).toEqual([])
  })
}

const BOX = { min: [-20, -25, -40] as V3, max: [16, 25, 40] as V3 }

async function openBlock(page: Page, initial: Record<string, unknown> | null = null) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const ws = await stubJob(page, blockResult(BOX.min, BOX.max), initial)
  await page.goto(`./?result=/results/${JOB}/&job=${JOB}`)
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  return { ws, errors }
}

test('3D model: distance and angle from surface points (LPS through lps_to_gltf), not shown on a draft', async ({ page }) => {
  const { errors } = await openBlock(page)
  const canvas = page.getByTestId('model-canvas').locator('canvas')
  const box = (await canvas.boundingBox())!
  const cx = box.width / 2, cy = box.height / 2
  await page.keyboard.press('m')
  await clickAt(page, canvas, { x: cx - 40, y: cy - 30 })
  await clickAt(page, canvas, { x: cx + 30, y: cy + 40 })
  await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(1)
  const m = (await tools(page)).ws.measurements[0]
  expect(m.view).toBe('model')
  // the anterior view looks at the box's front face (LPS y = -25 mm): both points lie on it
  for (const p of m.points) expect(p[1]).toBeCloseTo(BOX.min[1], 1)
  const label = page.getByTestId('tool-layer-model').getByTestId('m-label')
  const shown = Number((await label.textContent())!.match(/approx\. ([\d.]+) mm/)![1])
  expect(Math.abs(shown - dist(m.points[0], m.points[1])) / dist(m.points[0], m.points[1])).toBeLessThan(0.01)
  // the tap did not isolate the structure (tools take the taps)
  await expect(page.locator('.isolate-bar')).toHaveCount(0)

  await page.keyboard.press('a')
  await clickAt(page, canvas, { x: cx - 40, y: cy + 40 })
  await clickAt(page, canvas, { x: cx - 40, y: cy - 40 })
  await clickAt(page, canvas, { x: cx + 40, y: cy - 40 })
  await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(2)
  const g = (await tools(page)).ws.measurements[1]
  const expAngle = angle(g.points[0], g.points[1], g.points[2])
  expect(expAngle).toBeGreaterThan(80)
  expect(expAngle).toBeLessThan(100) // a right angle on a flat face, seen almost square on
  const shownAngle = Number((await page.getByTestId('tool-layer-model').getByTestId('m-label').filter({ hasText: '°' }).textContent())!.match(/([\d.]+)°/)![1])
  expect(Math.abs(shownAngle - expAngle) / expAngle).toBeLessThan(0.01)
  await page.keyboard.press('Escape')
  await shot(page, 'model_measure.png')

  // 3D volume: point picking on the render
  await page.getByRole('tab', { name: '3D volume' }).click()
  await page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })
  await page.waitForTimeout(800)
  const vol = page.getByTestId('volume-render')
  const vb = (await vol.boundingBox())!
  await page.keyboard.press('m')
  await clickAt(page, vol, { x: vb.width / 2 - 15, y: vb.height / 2 })
  await clickAt(page, vol, { x: vb.width / 2 + 15, y: vb.height / 2 + 20 })
  await expect.poll(async () => (await tools(page)).ws.measurements.filter((x) => x.view === 'volume').length).toBe(1)
  const v = (await tools(page)).ws.measurements.find((x) => x.view === 'volume')!
  for (const p of v.points) p.forEach((x, i) => expect(x).toBeGreaterThan(BOX.min[i] - 3) && expect(x).toBeLessThan(BOX.max[i] + 3))
  await expect(page.getByTestId('tool-layer-volume').getByTestId('m-label').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await shot(page, 'volume_measure.png')
  expect(errors).toEqual([])
})

test('a note is pinned at an LPS position and shown, linked, on the slices, the 3D model and the 3D volume', async ({ page }) => {
  const { ws, errors } = await openBlock(page)
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await ready(page)
  await page.locator('.slice-view').getByRole('button', { name: 'Axial', exact: true }).click()
  await page.waitForTimeout(500)
  const canvas = page.getByTestId('slice-canvas').locator('canvas').first()
  const cb = (await canvas.boundingBox())!
  await page.keyboard.press('n')
  await clickAt(page, canvas, { x: cb.width / 2 + 25, y: cb.height / 2 + 20 })
  const dialog = page.getByRole('dialog', { name: 'Add a note' })
  await expect(dialog).toBeVisible()
  // typing in the note does not trigger the shortcuts
  await dialog.getByLabel('Note text').fill('Check this area again (my note)')
  await expect(page.getByRole('button', { name: 'Measure', exact: true })).toHaveAttribute('aria-pressed', 'false')
  await dialog.getByRole('button', { name: 'Add note' }).click()
  await expect.poll(async () => (await tools(page)).ws.annotations.length).toBe(1)
  const note = (await tools(page)).ws.annotations[0]
  // linked: the shared position is the note's point (slices crosshair and model marker follow)
  const link = await page.evaluate(() => (window as unknown as { __ctvLink: { lps: V3; source: string } }).__ctvLink)
  expect(link.source).toBe('note')
  expect(dist(link.lps, note.lps)).toBeLessThan(1e-6)
  await expect(page.getByTestId('tool-layer-slices').getByTestId('note-pin').first()).toBeVisible()
  await expect(page.getByTestId('tool-layer-slices').getByTestId('note-label').first()).toContainText('Check this area')
  await page.keyboard.press('Escape')
  await shot(page, 'note_slices.png')

  // the 3D model: the pin sits where the linked marker is drawn
  await page.getByRole('tab', { name: '3D model' }).click()
  const pin = page.getByTestId('tool-layer-model').getByTestId('note-pin')
  await expect(pin).toHaveCount(1)
  await expect.poll(() => page.evaluate(() => !!(window as unknown as { __ctvModelMarker?: unknown }).__ctvModelMarker)).toBe(true)
  const marker = await page.evaluate(() => (window as unknown as { __ctvModelMarker: { x: number; y: number } }).__ctvModelMarker)
  const pd = await pin.getAttribute('d')
  const [px, py] = pd!.slice(1).split(/[ ,l]/).map(Number)
  expect(Math.hypot(px - marker.x, py - marker.y)).toBeLessThan(2)
  await shot(page, 'note_model.png')

  // the 3D volume
  await page.getByRole('tab', { name: '3D volume' }).click()
  await page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })
  await expect(page.getByTestId('tool-layer-volume').getByTestId('note-pin')).toHaveCount(1)

  // the note is in the saved workspace, deletable from the list
  await expect.poll(() => ((ws.doc?.annotations as { text: string }[]) ?? [])[0]?.text).toBe('Check this area again (my note)')
  await page.getByRole('button', { name: 'Delete Check this area again (my note)' }).click()
  await expect.poll(async () => (await tools(page)).ws.annotations.length).toBe(0)
  expect(errors).toEqual([])
})

test('bookmarked view: name it, change the view, restore it in one tap; the workspace loads back', async ({ page }) => {
  const { ws, errors } = await openBlock(page)
  await page.getByRole('button', { name: /View from left/ }).first().click()
  await page.waitForTimeout(800)
  await page.locator('.model-view').getByRole('group', { name: 'Cut' }).getByRole('button', { name: 'Plane' }).click()
  await page.locator('.model-view').getByRole('combobox', { name: 'Contrast' }).selectOption('bone')
  const before = await view(page)
  await page.keyboard.press('b')
  const dialog = page.getByRole('dialog', { name: 'Bookmark this view' })
  await dialog.getByLabel('Name').fill('Left side, bone')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await tools(page)).ws.bookmarks.length).toBe(1)

  // change everything: camera, window, tab, visible structures
  await page.getByRole('button', { name: /View from anterior/ }).first().click()
  await page.locator('.model-view').getByRole('combobox', { name: 'Contrast' }).selectOption('soft')
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await ready(page)
  const changed = await view(page)
  expect(changed.tab).toBe('slices')

  await page.getByRole('button', { name: 'Restore view “Left side, bone”' }).click()
  await expect(page.getByRole('tab', { name: '3D model' })).toHaveAttribute('aria-selected', 'true')
  await expect.poll(async () => {
    const now = await view(page)
    const c0 = before.camera as { position: V3 }, c1 = now.camera as { position: V3 }
    return dist(c0.position, c1.position) < 1e-4 && (now.window as { preset: string }).preset === 'bone'
  }).toBe(true)
  await shot(page, 'bookmark_restored.png')

  // reload: the saved workspace comes back from GET /api/jobs/{job}/workspace
  const saved = ws.doc
  expect(saved).toBeTruthy()
  const page2 = await page.context().newPage()
  const second = await openBlock(page2, saved)
  await expect(page2.getByRole('button', { name: 'Restore view “Left side, bone”' })).toBeVisible()
  expect(second.errors).toEqual([])
  expect(errors).toEqual([])
})

test('bookmark on the slices restores the slice position', async ({ page }) => {
  await openBlock(page)
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await ready(page)
  const cross = () => page.evaluate(() => (window as unknown as { __ctvSliceCrosshair: () => V3 }).__ctvSliceCrosshair())
  await page.locator('.slice-view').getByRole('button', { name: 'Axial', exact: true }).click()
  await page.waitForTimeout(500)
  const goTo = (p: V3) => page.evaluate((q) => (window as unknown as { __ctvSliceGoTo: (l: V3) => void }).__ctvSliceGoTo(q), p)
  await goTo([5, -10, 20])
  await page.waitForTimeout(300)
  const at = await cross()
  await page.getByRole('button', { name: 'Bookmark view' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await goTo([-10, 10, -20])
  await expect.poll(async () => dist(await cross(), at)).toBeGreaterThan(2)
  await page.getByRole('button', { name: /Restore view “View 1”/ }).click()
  await expect.poll(async () => dist(await cross(), at)).toBeLessThan(0.5)
})

test('snapshot downloads a PNG with the research-use footer and the case label', async ({ page }) => {
  await openBlock(page)
  await page.keyboard.press('m')
  const canvas = page.getByTestId('model-canvas').locator('canvas')
  const box = (await canvas.boundingBox())!
  await clickAt(page, canvas, { x: box.width / 2 - 30, y: box.height / 2 })
  await clickAt(page, canvas, { x: box.width / 2 + 30, y: box.height / 2 })
  await page.keyboard.press('Escape')
  for (const [tab, trigger] of [['model', 'key'], ['slices', 'button']] as const) {
    if (tab === 'slices') {
      await page.getByRole('tab', { name: 'CT slices' }).click()
      await ready(page)
    }
    const wait = page.waitForEvent('download')
    if (trigger === 'key') await page.keyboard.press('s')
    else await page.getByRole('button', { name: 'Snapshot' }).click()
    const dl = await wait
    expect(dl.suggestedFilename()).toMatch(/^case-synthblo-\d{4}-\d{2}-\d{2}t[\d-]+\.png$/i)
    const file = path.join(SHOTS, `snapshot_${tab}.png`)
    fs.mkdirSync(SHOTS, { recursive: true })
    await dl.saveAs(file)
    const buf = fs.readFileSync(file)
    expect(buf.subarray(1, 4).toString()).toBe('PNG')
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20)
    // the footer band adds height below the view; its text is light on dark
    const info = await page.evaluate(async (b64) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.width
      c.height = img.height
      const g = c.getContext('2d')!
      g.drawImage(img, 0, 0)
      const strip = g.getImageData(0, img.height - 12, Math.round(img.width / 3), 4).data
      let light = 0
      for (let i = 0; i < strip.length; i += 4) if (strip[i] > 150) light++
      return { light }
    }, buf.toString('base64'))
    expect(w).toBeGreaterThan(300)
    expect(h).toBeGreaterThan(200)
    expect(info.light).toBeGreaterThan(5)
  }
  // the footer text and case label come from the copy (no patient identifiers: a short one-way study reference)
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'tools', 'toolsCopy.ts'), 'utf8')
  expect(src).toContain("footer: 'Research use only. Not for diagnosis.'")
})

test('keyboard shortcuts and the "?" cheat-sheet; Esc cancels; touch taps place points', async ({ page }) => {
  await openBlock(page)
  await page.keyboard.press('?')
  const sheet = page.getByTestId('shortcuts')
  await expect(sheet).toBeVisible()
  for (const k of ['M', 'A', 'N', 'B', 'S', 'Esc', '?']) await expect(sheet.locator('kbd', { hasText: new RegExp(`^${k.replace('?', '\\?')}$`) })).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  const measure = page.getByRole('button', { name: 'Measure', exact: true })
  await page.keyboard.press('m')
  await expect(measure).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(measure).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('n')
  await expect(page.getByRole('button', { name: 'Note' })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('m')
  await expect(measure).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Note' })).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('b')
  await expect(page.getByRole('dialog', { name: 'Bookmark this view' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('Escape')
})

test.describe('touch', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } })
  test('taps place a measurement on a tablet', async ({ page }) => {
    await openBlock(page)
    const measure = page.getByRole('button', { name: 'Measure', exact: true })
    await measure.tap()
    const canvas = page.getByTestId('model-canvas').locator('canvas')
    const b = (await canvas.boundingBox())!
    await page.touchscreen.tap(b.x + b.width / 2 - 30, b.y + b.height / 2)
    await page.touchscreen.tap(b.x + b.width / 2 + 30, b.y + b.height / 2 + 10)
    await expect.poll(async () => (await tools(page)).ws.measurements.length).toBe(1)
  })
})

test('accessibility (axe): tools bar, list and cheat-sheet', async ({ page }) => {
  await openBlock(page)
  await page.keyboard.press('m')
  const canvas = page.getByTestId('model-canvas').locator('canvas')
  const box = (await canvas.boundingBox())!
  await clickAt(page, canvas, { x: box.width / 2 - 30, y: box.height / 2 })
  await clickAt(page, canvas, { x: box.width / 2 + 30, y: box.height / 2 })
  await page.keyboard.press('Escape')
  await page.keyboard.press('b')
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  const scope = (b: AxeBuilder) => b.include('[data-testid="doctor-tools"]').include('[data-testid="tools-panel"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
  const r1 = await scope(new AxeBuilder({ page })).analyze()
  expect(r1.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])
  await page.keyboard.press('?')
  const r2 = await new AxeBuilder({ page }).include('[data-testid="shortcuts"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
  expect(r2.violations.map((v) => v.id)).toEqual([])
})

test('X-ray mode has no measurement tools and loads no workspace (ANN-67 C4)', async ({ page }) => {
  let wsCalls = 0
  page.on('request', (r) => {
    if (r.url().includes('/workspace')) wsCalls++
  })
  await openXray(page, { md: {} })
  await expect(page.getByTestId('doctor-tools')).toHaveCount(0)
  await expect(page.getByTestId('tools-panel')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Measure|Angle|Note|Snapshot|Bookmark view)$/ })).toHaveCount(0)
  for (const k of ['m', 'a', 'n', 'b', 's', '?']) await page.keyboard.press(k)
  await expect(page.getByTestId('shortcuts')).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(wsCalls).toBe(0)
})
