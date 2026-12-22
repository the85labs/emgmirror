// "Explain to patient" (?mode=explain): light model first, then full detail; parts, sides, marks, drawing; recovery
// when the device drops the 3D view; tablet, laptop and phone sizes. Runs on the public reference skeleton.
import { expect, test, type Page } from '@playwright/test'
import { noHorizontalScroll } from './helpers'

const URL_ = './?result=demo/whole-skeleton/&mode=explain'
const canvas = (page: Page) => page.getByTestId('explain-canvas')
const bone = (page: Page) => page.getByTestId('explain-bone')

async function open(page: Page, url = URL_) {
  await page.goto(url)
  await expect(page.getByRole('group', { name: 'Body part' })).toBeVisible()
}
const fullDetail = (page: Page) => page.waitForFunction(() => !!(window as unknown as { __ctvExplain?: unknown }).__ctvExplain)

/** Share of the stage's pixels that are bone-coloured, from a screenshot (the canvas keeps no drawing buffer). */
async function boneShare(page: Page): Promise<number> {
  const png = (await canvas(page).screenshot()).toString('base64')
  return page.evaluate(async (b64) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const c = document.createElement('canvas')
    c.width = img.width
    c.height = img.height
    const g = c.getContext('2d')!
    g.drawImage(img, 0, 0)
    const d = g.getImageData(0, 0, c.width, c.height).data
    let n = 0
    for (let i = 0; i < d.length; i += 4) if (d[i] > 110 && d[i] > d[i + 2] + 8) n++
    return n / (d.length / 4)
  }, png)
}

test.describe('explain to patient', () => {
  test.use({ viewport: { width: 1180, height: 820 } })

  test('shows the light model first and swaps in the full one', async ({ page }) => {
    let release = () => {}
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/combined_web.glb*', async (r) => {
      await held
      await r.continue()
    })
    await open(page) // the screen is usable while the full model is still on its way
    expect(await boneShare(page)).toBeGreaterThan(0.01)
    expect(await page.evaluate(() => (window as unknown as { __ctvExplain?: unknown }).__ctvExplain)).toBeUndefined()
    release()
    await fullDetail(page)
    const tris = await page.evaluate(() => (window as unknown as { __ctvExplain: { triangles: number } }).__ctvExplain.triangles)
    expect(tris).toBeGreaterThan(1_000_000)
    expect(await boneShare(page)).toBeGreaterThan(0.01)
  })

  test('says so when the full detail does not load, and keeps the light model', async ({ page }) => {
    await page.route('**/combined_web.glb*', (r) => r.abort())
    await open(page)
    await expect(page.getByText('The full detail did not load.')).toBeVisible()
    expect(await boneShare(page)).toBeGreaterThan(0.01)
  })

  test('picks a part and a side, names a bone and shows it alone', async ({ page }) => {
    await open(page)
    await page.getByRole('button', { name: 'Knee', exact: true }).click()
    await page.getByRole('group', { name: 'Side', exact: true }).getByRole('button', { name: 'Left' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Left knee')
    await page.waitForTimeout(600) // the camera move
    // the choice offers the left knee's bones only
    const names = await page.getByLabel('Or choose a bone').locator('option').allTextContents()
    expect(names).toContain('Left thigh bone (femur)')
    expect(names.filter((n) => n.startsWith('Right'))).toEqual([])
    // a tap on the stage names what is under the finger: the kneecap is framed in the middle, seen from the front
    const b = (await canvas(page).boundingBox())!
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
    await expect(bone(page)).toHaveText('Left kneecap (patella)')
    await page.getByRole('button', { name: 'Show this bone alone' }).click()
    await expect(page.getByRole('button', { name: 'Show the others again' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('left and right follow the view direction', async ({ page }) => {
    await open(page)
    const edges = () => page.locator('.ex-edge').allTextContents()
    await expect.poll(edges).toEqual(['Right', 'Left']) // facing the patient
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect.poll(edges).toEqual(['Left', 'Right'])
    // the bone under the finger agrees: from the back, the patient's left is on the left of the screen
    await page.getByRole('button', { name: 'Hip', exact: true }).click()
    await page.waitForTimeout(600)
    await page.getByLabel('Or choose a bone').selectOption('hip_left')
    await expect(bone(page)).toHaveText('Left hip bone')
  })

  test('marks a point with a note, draws, undoes, and shows the notes to the patient', async ({ page }) => {
    await open(page)
    await page.getByRole('button', { name: 'Knee', exact: true }).click()
    await page.getByRole('button', { name: 'Left', exact: true }).click()
    await page.waitForTimeout(600)
    const b = (await canvas(page).boundingBox())!
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2
    await page.getByRole('button', { name: 'Mark', exact: true }).click()
    await page.mouse.click(cx, cy)
    await expect(page.getByLabel('Note 1')).toHaveValue('Left kneecap (patella)')
    await page.getByLabel('Note 1').fill('Where it hurts')
    const pin = (await page.locator('.ex-pins span').boundingBox())!
    expect(Math.hypot(pin.x + pin.width / 2 - cx, pin.y + pin.height / 2 - cy)).toBeLessThan(4)

    await page.getByRole('button', { name: 'Draw', exact: true }).click()
    await page.mouse.move(cx - 20, cy)
    await page.mouse.down()
    await page.mouse.move(cx + 20, cy + 6, { steps: 8 })
    await page.mouse.up()
    await page.getByRole('button', { name: 'Undo' }).click() // takes back the drawing, not the point
    await expect(page.getByLabel('Note 1')).toHaveValue('Where it hurts')

    await page.getByRole('button', { name: 'Patient view' }).click()
    await expect(page.getByRole('complementary')).toHaveCount(0)
    await expect(page.getByRole('list', { name: 'Points to discuss' })).toContainText('Where it hurts')
    await page.getByRole('button', { name: 'Doctor controls' }).click()
    await page.getByRole('button', { name: 'Remove point 1' }).click()
    await expect(page.locator('.ex-pins span')).toHaveCount(0)
  })

  test('keyboard: the stage turns and zooms', async ({ page }) => {
    await open(page)
    await canvas(page).focus()
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft') // 90 degrees
    await expect.poll(() => page.locator('.ex-edge').allTextContents()).toEqual(['', ''])
    const before = await boneShare(page)
    for (let i = 0; i < 4; i++) await page.keyboard.press('+')
    await expect.poll(() => boneShare(page)).toBeGreaterThan(before)
  })

  test('comes back with the same view and points after the device drops the 3D view', async ({ page }) => {
    await open(page)
    await fullDetail(page)
    await page.getByRole('button', { name: 'Knee', exact: true }).click()
    await page.getByRole('button', { name: 'Left', exact: true }).click()
    await page.waitForTimeout(600)
    const before = await boneShare(page)
    await canvas(page).locator('canvas').evaluate((c: HTMLCanvasElement) => c.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext())
    await expect(page.getByText('The device paused the 3D view. Restoring it.')).toBeVisible()
    await expect(page.getByText('The device paused the 3D view. Restoring it.')).toHaveCount(0)
    await expect.poll(async () => Math.abs((await boneShare(page)) - before)).toBeLessThan(0.02)
  })

  test('a case without a finished model points to the full viewer', async ({ page }) => {
    await page.goto('./?result=no-such-case/&mode=explain')
    await expect(page.getByText('There are no 3D bones to show yet')).toBeVisible()
    await expect(page.locator('.ex-wait a')).toHaveAttribute('href', /\?result=no-such-case/)
  })

  test('the viewer links here and back, and the slice viewer is not downloaded', async ({ page }) => {
    const urls: string[] = []
    page.on('request', (r) => urls.push(r.url()))
    await open(page)
    expect(urls.filter((u) => /niivue|App-/.test(u))).toEqual([])
    await page.getByRole('link', { name: 'Full viewer' }).click()
    await expect(page.getByTestId('explain-link')).toBeVisible()
    await page.getByTestId('explain-link').click()
    await expect(page.getByTestId('explain')).toBeVisible()
  })
})

test.describe('the full viewer', () => {
  test.use({ viewport: { width: 1180, height: 820 }, serviceWorkers: 'block' }) // the held download must not go through the worker
  const camera = (page: Page) => page.getByTestId('model-canvas').getAttribute('data-camera')
  const ctv = (page: Page) => page.evaluate(() => (window as unknown as { __ctv?: { triangles: number; fullDetail?: boolean } }).__ctv)

  test('is ready with the light model, then swaps in the full one without moving the camera', async ({ page }) => {
    let release = () => {}
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/combined_web.glb*', async (r) => {
      await held
      await r.continue()
    })
    await page.goto('./?result=demo/whole-skeleton/')
    await page.waitForFunction(() => !!(window as unknown as { __ctv?: unknown }).__ctv)
    expect((await ctv(page))!.triangles).toBeLessThan(200_000)
    await page.getByTestId('model-canvas').focus()
    await page.keyboard.press('ArrowRight')
    const pose = await camera(page)
    release()
    await page.waitForFunction(() => (window as unknown as { __ctv: { fullDetail?: boolean } }).__ctv.fullDetail)
    expect((await ctv(page))!.triangles).toBeGreaterThan(1_000_000)
    expect(await camera(page)).toBe(pose)
  })

  test('comes back with the same camera after the device drops the 3D view', async ({ page }) => {
    await page.goto('./?result=demo/whole-skeleton/')
    await page.waitForFunction(() => (window as unknown as { __ctv?: { fullDetail?: boolean } }).__ctv?.fullDetail)
    const box = page.getByTestId('model-canvas')
    await box.focus()
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(400)
    const pose = (await camera(page))!.split(',').map(Number)
    await box.locator('canvas').first().evaluate((c: HTMLCanvasElement) => c.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext())
    await expect(page.getByTestId('model-restoring')).toBeVisible()
    await expect(page.getByTestId('model-restoring')).toHaveCount(0)
    await expect.poll(async () => Math.max(...(await camera(page))!.split(',').map((v, i) => Math.abs(Number(v) - pose[i])))).toBeLessThan(0.002)
    // the new canvas draws the model again
    await expect.poll(() => box.locator('canvas').first().evaluate((c: HTMLCanvasElement) => {
      const o = document.createElement('canvas')
      o.width = o.height = 64
      const g = o.getContext('2d')!
      g.drawImage(c, 0, 0, 64, 64)
      const d = g.getImageData(0, 0, 64, 64).data
      let n = 0
      for (let i = 0; i < d.length; i += 4) if (d[i] > 120 && d[i] > d[i + 2]) n++
      return n
    })).toBeGreaterThan(10)
  })
})

for (const [name, width, height] of [['iPad upright', 820, 1180], ['iPad sideways', 1180, 820], ['laptop', 1440, 900], ['phone', 390, 844], ['small phone', 320, 568]] as const)
  test(`fits ${name}: no sideways scroll, finger-sized controls, notice in view`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await open(page)
    await noHorizontalScroll(page)
    const small = await page.locator('.explain :is(button, a, select, input):visible').evaluateAll((els) =>
      els.map((e) => ({ t: e.textContent, r: e.getBoundingClientRect() })).filter(({ r }) => r.height < 43.5 || r.width < 43.5).map(({ t }) => t))
    expect(small).toEqual([])
    await expect(page.getByText('Research use only.')).toBeInViewport()
    expect((await canvas(page).boundingBox())!.height).toBeGreaterThan(height * 0.3)
    if (process.env.EXPLAIN_SHOTS) {
      await fullDetail(page)
      await page.getByRole('button', { name: 'Knee', exact: true }).click()
      await page.waitForTimeout(600)
      await page.screenshot({ path: `${process.env.EXPLAIN_SHOTS}/${name.replaceAll(' ', '-')}.png` })
    }
  })
