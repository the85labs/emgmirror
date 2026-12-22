// ANN-86 DW-5: post-op compare (?compare=<jobA>,<jobB>) with two synthetic results. No patient data.
import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import type { Vec3 } from '../src/lib/coords'
import { BOX_A, BOX_B, JOB_A, JOB_B, serveCases, syntheticCase } from './care_helpers'

const SHOTS = !!process.env.SCREENSHOTS
const OUT = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'ct_platform', 'results', 'img', 'ANN-86')
test.use({ serviceWorkers: 'block', viewport: { width: 1400, height: 860 } })

type PaneState = { tab: string; lps: Vec3 | null; win: { centre: number; width: number; preset: string }; modelReady: boolean; linkOk: boolean }
const pane = (page: Page, side: 'A' | 'B') => page.evaluate((s) => (window as unknown as { __ctvCompare?: Record<string, PaneState> }).__ctvCompare?.[s] as PaneState, side)
const cam = async (page: Page, side: 'A' | 'B') => (await page.getByTestId(`pane-${side}`).getByTestId('model-canvas').getAttribute('data-camera')) ?? ''
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

async function openCompare(page: Page, jobs = `${JOB_A},${JOB_B}`, cases = [syntheticCase(JOB_A, BOX_A), syntheticCase(JOB_B, BOX_B, { name: 'Other block' })]) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await serveCases(page, cases)
  await page.goto(`./?compare=${jobs}`)
  return errors
}

async function waitModels(page: Page) {
  await expect.poll(async () => (await pane(page, 'A'))?.modelReady && (await pane(page, 'B'))?.modelReady, { timeout: 60_000 }).toBe(true)
  await expect.poll(() => cam(page, 'A')).not.toBe('')
  await expect.poll(() => cam(page, 'B')).not.toBe('')
}

async function dragModel(page: Page, side: 'A' | 'B', dx: number) {
  const box = (await page.getByTestId(`pane-${side}`).getByTestId('model-canvas').boundingBox())!
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= 10; i++) await page.mouse.move(x + (dx * i) / 10, y + (dx * i) / 40)
  await page.mouse.up()
}

test('two cases side by side with the alignment label, both panes in the same mode', async ({ page }) => {
  const errors = await openCompare(page)
  await expect(page.getByTestId('compare-aligned')).toHaveText('Views are aligned by scan coordinates only; studies are not registered to each other.')
  await expect(page.getByTestId('pane-A')).toContainText('Case A')
  await expect(page.getByTestId('pane-B')).toContainText('Case B')
  await waitModels(page)
  const a = (await page.getByTestId('pane-A').boundingBox())!
  const b = (await page.getByTestId('pane-B').boundingBox())!
  expect(b.x).toBeGreaterThan(a.x + a.width - 4) // side by side
  expect(Math.abs(b.y - a.y)).toBeLessThan(2)
  await page.getByTestId('compare-both-slices').click()
  expect((await pane(page, 'A')).tab).toBe('slices')
  expect((await pane(page, 'B')).tab).toBe('slices')
  await expect(page.getByTestId('pane-A').getByTestId('slice-canvas')).toBeVisible()
  await expect(page.getByTestId('pane-B').getByTestId('slice-canvas')).toBeVisible()
  await page.getByTestId('compare-both-model').click()
  if (SHOTS) {
    fs.mkdirSync(OUT, { recursive: true })
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(OUT, 'compare_desktop_model.png') })
  }
  expect(errors).toEqual([])
})

test('each pane switches mode on its own', async ({ page }) => {
  await openCompare(page)
  await waitModels(page)
  await page.getByTestId('pane-B-tab-volume').click()
  expect((await pane(page, 'A')).tab).toBe('model')
  expect((await pane(page, 'B')).tab).toBe('volume')
  await expect(page.getByTestId('pane-A').getByTestId('model-canvas')).toBeVisible()
  await expect(page.getByTestId('pane-B').getByTestId('volume-canvas')).toBeVisible()
  await expect(page.getByTestId('pane-B').getByTestId('model-canvas')).toBeHidden()
})

test('linked: the 3D camera follows; unlinked: it does not', async ({ page }) => {
  await openCompare(page)
  await waitModels(page)
  await expect(page.getByTestId('compare-lock')).toBeChecked()
  const b0 = await cam(page, 'B')
  await dragModel(page, 'A', 160)
  await expect.poll(() => cam(page, 'B')).not.toBe(b0)
  await expect.poll(async () => (await cam(page, 'B')) === (await cam(page, 'A'))).toBe(true)
  // and the other way round
  await dragModel(page, 'B', -120)
  await expect.poll(async () => (await cam(page, 'A')) === (await cam(page, 'B'))).toBe(true)
  // unlink: A moves alone
  await page.getByTestId('compare-lock').uncheck()
  const bFixed = await cam(page, 'B')
  await dragModel(page, 'A', 150)
  await expect.poll(() => cam(page, 'A')).not.toBe(bFixed)
  await page.waitForTimeout(400)
  expect(await cam(page, 'B')).toBe(bFixed)
  // link again: B takes A's camera
  await page.getByTestId('compare-lock').check()
  await expect.poll(async () => (await cam(page, 'B')) === (await cam(page, 'A'))).toBe(true)
})

test('linked: slice position (LPS mm) and contrast follow; unlinked they stay apart', async ({ page }) => {
  await openCompare(page)
  await page.getByTestId('compare-both-slices').click()
  for (const s of ['A', 'B'] as const) await expect(page.getByTestId(`pane-${s}`).getByText('Loading CT slices…')).toBeHidden({ timeout: 60_000 })
  await page.getByRole('button', { name: 'Point' }).click()
  const canvas = page.getByTestId('pane-A').getByTestId('slice-canvas').locator('canvas')
  await expect(canvas).toBeVisible()
  const box = (await canvas.boundingBox())!
  await canvas.click({ position: { x: box.width * 0.3, y: box.height * 0.3 } })
  await expect.poll(async () => (await pane(page, 'A')).lps).not.toBeNull()
  const a = (await pane(page, 'A')).lps!
  await expect.poll(async () => {
    const b = (await pane(page, 'B')).lps
    return b ? dist(a, b) : Infinity
  }).toBeLessThan(0.001)
  // B's slice crosshair (NiiVue, RAS) sits at the same LPS point: RAS = (-x, -y, z)
  await expect(page.getByTestId('pane-B-lps')).toHaveText(`LPS ${a.map((v) => v.toFixed(1)).join(', ')} mm`)
  // contrast
  await page.getByTestId('pane-A-window').selectOption('bone')
  await expect.poll(async () => (await pane(page, 'B')).win.preset).toBe('bone')
  expect((await pane(page, 'B')).win).toMatchObject({ centre: 500, width: 2000 })
  if (SHOTS) {
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(OUT, 'compare_desktop_slices_linked.png') })
  }
  // unlinked
  await page.getByTestId('compare-lock').uncheck()
  await page.getByTestId('pane-A-window').selectOption('lung')
  await page.waitForTimeout(300)
  expect((await pane(page, 'A')).win.preset).toBe('lung')
  expect((await pane(page, 'B')).win.preset).toBe('bone')
  const bBefore = (await pane(page, 'B')).lps!
  await canvas.click({ position: { x: box.width * 0.33, y: box.height * 0.42 } })
  await expect.poll(async () => dist((await pane(page, 'A')).lps!, a)).toBeGreaterThan(1)
  expect(dist((await pane(page, 'B')).lps!, bBefore)).toBeLessThan(0.001)
})

test('a model click in one pane puts the position into both panes (linked)', async ({ page }) => {
  await openCompare(page)
  await waitModels(page)
  const c = page.getByTestId('pane-A').getByTestId('model-canvas')
  const box = (await c.boundingBox())!
  await c.click({ position: { x: box.width / 2 + 10, y: box.height / 2 - 10 } })
  await expect.poll(async () => (await pane(page, 'A')).lps).not.toBeNull()
  const a = (await pane(page, 'A')).lps!
  expect(a[1]).toBeCloseTo(BOX_A.min[1], 1) // the front face of block A
  expect(dist((await pane(page, 'B')).lps!, a)).toBeLessThan(0.001)
})

test('phone: panes stack vertically', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openCompare(page)
  await expect(page.getByTestId('pane-B')).toBeAttached()
  const a = (await page.getByTestId('pane-A').boundingBox())!
  const b = (await page.getByTestId('pane-B').boundingBox())!
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height - 4)
  expect(Math.abs(a.x - b.x)).toBeLessThan(2)
  expect(a.width).toBeLessThanOrEqual(390)
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(over).toBeLessThanOrEqual(0)
  await expect(page.getByTestId('compare-aligned')).toBeVisible()
  if (SHOTS) {
    await waitModels(page)
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(OUT, 'compare_phone_stacked.png'), fullPage: true })
  }
})

test('a case that is not mine (404) shows a plain note; a bad address asks for two cases', async ({ page }) => {
  await openCompare(page, `${JOB_A},cccccccccccccccccccccccc`, [syntheticCase(JOB_A, BOX_A)])
  await expect(page.getByTestId('pane-B-missing')).toHaveText('This case is not available. It may have been deleted, or it is not yours.')
  await expect(page.getByTestId('pane-A')).toContainText('Case A')
  await page.goto(`./?compare=${JOB_A}`)
  await expect(page.getByRole('alert')).toContainText('Open two cases to compare')
})
