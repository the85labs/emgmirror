// ANN-86 DW-5: OR mode (?mode=or) at tablet size with touch. Synthetic result only.
import { expect, test, type CDPSession, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { BOX_A, CACHE_KEY, JOB_A, serveCases, syntheticCase } from './care_helpers'

const SHOTS = !!process.env.SCREENSHOTS
const OUT = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'ct_platform', 'results', 'img', 'ANN-86')

// iPad (gen 7) landscape, in Chromium: touch, coarse pointer, tablet viewport
test.use({
  serviceWorkers: 'block',
  viewport: { width: 1080, height: 810 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
  userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
})

const URL_OR = `./?result=${encodeURIComponent(`/results/${JOB_A}/`)}&job=${JOB_A}&mode=or`

async function openOr(page: Page, init?: () => void) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  if (init) await page.addInitScript(init)
  await serveCases(page, [syntheticCase(JOB_A, BOX_A)])
  await page.goto(URL_OR)
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  return errors
}

const camera = (page: Page) => page.getByTestId('model-canvas').getAttribute('data-camera')
const camVec = async (page: Page) => (await camera(page))!.split(',').map(Number)

async function touchDrag(cdp: CDPSession, from: [number, number][], to: [number, number][], steps = 12) {
  const pts = (k: number) => from.map((f, i) => ({ x: f[0] + ((to[i][0] - f[0]) * k) / steps, y: f[1] + ((to[i][1] - f[1]) * k) / steps, id: i }))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(0) })
  for (let k = 1; k <= steps; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts(k) })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

test('OR mode: full-screen chrome, large touch targets, high-contrast dark theme', async ({ page }) => {
  const errors = await openOr(page)
  const bar = page.getByTestId('or-bar')
  await expect(bar).toBeVisible()
  await expect(page.locator('.topbar')).toBeHidden()
  await expect(page.locator('#sidebar')).toBeHidden()
  await expect(page.getByTestId('delete-upload')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'New scan' })).toBeHidden()
  await expect(page.getByTestId('notice')).toBeVisible() // the research-use notice stays
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
  expect(new URL(page.url()).searchParams.get('mode')).toBe('or')
  // every OR control is at least 56 px in both directions
  for (const b of await bar.getByRole('button').all()) {
    const box = (await b.boundingBox())!
    expect(box.height, await b.innerText()).toBeGreaterThanOrEqual(56)
    expect(box.width, await b.innerText()).toBeGreaterThanOrEqual(56)
  }
  for (const b of await page.locator('.model-view .toolbar button').all()) {
    if (!(await b.isVisible())) continue
    expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(56)
  }
  // high contrast: white on black, yellow selection
  const colours = await page.evaluate(() => {
    const app = getComputedStyle(document.querySelector('.app')!)
    const on = getComputedStyle(document.querySelector('.or-switch [aria-checked="true"]')!)
    return { bg: app.backgroundColor, fg: app.color, sel: on.backgroundColor, label: parseFloat(on.fontSize) }
  })
  expect(colours).toMatchObject({ bg: 'rgb(0, 0, 0)', fg: 'rgb(255, 255, 255)', sel: 'rgb(255, 210, 63)' })
  expect(colours.label).toBeGreaterThanOrEqual(20)
  if (SHOTS) {
    fs.mkdirSync(OUT, { recursive: true })
    await page.waitForTimeout(800)
    await page.screenshot({ path: path.join(OUT, 'or_mode_ipad_model.png') })
  }
  expect(errors).toEqual([])
})

test('OR mode: one large control switches 3D model, volume and slices', async ({ page }) => {
  await openOr(page)
  await page.getByTestId('or-tab-slices').tap()
  await expect(page.getByTestId('or-tab-slices')).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.slice-view')).toBeVisible()
  await expect(page.locator('.model-view')).toBeHidden()
  await expect(page.getByText('Loading CT slices…')).toBeHidden({ timeout: 60_000 })
  if (SHOTS) await page.screenshot({ path: path.join(OUT, 'or_mode_ipad_slices.png') })
  await page.getByTestId('or-tab-volume').tap()
  await expect(page.locator('.volume-view')).toBeVisible()
  await page.waitForFunction(() => (window as unknown as { __ctvVolume?: unknown }).__ctvVolume, null, { timeout: 60_000 })
  await page.getByTestId('or-tab-model').tap()
  await expect(page.locator('.model-view')).toBeVisible()
})

test('OR mode: touch gestures rotate and pinch-zoom the 3D model', async ({ page }) => {
  await openOr(page)
  const canvas = page.getByTestId('model-canvas')
  await expect.poll(() => camera(page)).not.toBeNull()
  const box = (await canvas.boundingBox())!
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2
  const cdp = await page.context().newCDPSession(page)
  const before = await camVec(page)
  await touchDrag(cdp, [[cx - 120, cy]], [[cx + 120, cy]])
  await expect.poll(async () => {
    const now = await camVec(page)
    return Math.hypot(now[0] - before[0], now[2] - before[2])
  }).toBeGreaterThan(0.01)
  // two-finger pinch out: the camera moves closer to the target
  const d0 = Math.hypot(...(await camVec(page)))
  await touchDrag(cdp, [[cx - 40, cy], [cx + 40, cy]], [[cx - 220, cy], [cx + 220, cy]])
  await expect.poll(async () => Math.hypot(...(await camVec(page)))).toBeLessThan(d0 * 0.9)
})

test('OR mode: Pin for OR calls the pin API and the offline indicator follows the network', async ({ page, context }) => {
  await openOr(page)
  const pin = page.getByTestId('or-pin')
  await expect(pin).toHaveText('Pin for OR')
  await pin.tap()
  await expect(pin).toHaveAttribute('aria-pressed', 'true')
  await expect(pin).toHaveText('Pinned for OR')
  // the case's files are really on the device (DW-2), not only marked as pinned
  const pinnedFiles = () =>
    page.evaluate(async ([k, j]) => (await (await caches.open(`ctv-pin-${k}`)).keys()).map((r) => new URL(r.url).pathname).filter((p) => p.includes(j)), [CACHE_KEY, JOB_A])
  expect(await pinnedFiles()).toEqual(expect.arrayContaining([`/results/${JOB_A}/manifest.json`, `/results/${JOB_A}/combined_web.glb`]))
  await expect(page.getByTestId('or-offline')).toHaveText('Online')
  await context.setOffline(true)
  await expect(page.getByTestId('or-offline')).toHaveText('Offline. This case is pinned to this device.')
  await pin.tap() // unpin
  await expect(pin).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByTestId('or-offline')).toHaveText('Offline. This case is not pinned; some views may not load.')
  expect(await pinnedFiles()).toEqual([])
  if (SHOTS) await page.screenshot({ path: path.join(OUT, 'or_mode_ipad_offline.png') })
  await context.setOffline(false)
  await expect(page.getByTestId('or-offline')).toHaveText('Online')
})

test('OR mode: screen wake lock is taken, with a plain fallback where unavailable', async ({ page }) => {
  await openOr(page, () => {
    const w = window as unknown as { __wl: number }
    w.__wl = 0
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: async () => (w.__wl++, { release: async () => undefined, addEventListener: () => undefined }) },
    })
  })
  await expect(page.getByTestId('or-awake')).toHaveText('Screen stays on')
  expect(await page.evaluate(() => (window as unknown as { __wl: number }).__wl)).toBeGreaterThanOrEqual(1)
})

test('OR mode: no wake lock API shows the fallback note', async ({ page }) => {
  await openOr(page, () => {
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: undefined })
  })
  await expect(page.getByTestId('or-awake')).toHaveText('Screen may dim: keep-awake is not available in this browser')
})

test('OR mode: full screen on request', async ({ page }) => {
  await openOr(page)
  await page.getByTestId('or-fullscreen').click()
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await expect(page.getByTestId('or-fullscreen')).toHaveText('Leave full screen')
  await page.getByTestId('or-fullscreen').click()
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
})

test('OR mode: leaving asks first (exit button, back button, closing the tab)', async ({ page }) => {
  await openOr(page)
  await page.getByTestId('or-exit').tap()
  const dialog = page.getByTestId('or-leave')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Leave the OR view?')
  if (SHOTS) await page.screenshot({ path: path.join(OUT, 'or_mode_ipad_leave.png') })
  await dialog.getByRole('button', { name: 'Stay' }).tap()
  await expect(dialog).toBeHidden()
  // back button: caught, the page stays and asks
  await page.goBack()
  await expect(dialog).toBeVisible()
  expect(new URL(page.url()).searchParams.get('mode')).toBe('or')
  await dialog.getByRole('button', { name: 'Stay' }).tap()
  // closing the tab triggers the browser's own leave question
  const asked = new Promise<string>((resolve) => page.once('dialog', (d) => { resolve(d.type()); void d.accept() }))
  await page.close({ runBeforeUnload: true })
  expect(await asked).toBe('beforeunload')
})

test('OR mode: Leave opens the normal viewer for the same case', async ({ page }) => {
  await openOr(page)
  await page.getByTestId('or-exit').tap()
  await page.getByTestId('or-leave').getByRole('button', { name: 'Leave' }).tap()
  await page.waitForURL((u) => !u.searchParams.has('mode'))
  expect(new URL(page.url()).searchParams.get('job')).toBe(JOB_A)
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  await expect(page.locator('.topbar')).toBeVisible()
  await expect(page.getByTestId('or-bar')).toHaveCount(0)
})
