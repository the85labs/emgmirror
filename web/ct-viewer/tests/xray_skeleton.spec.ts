import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { axe, changeTo, confirmForm, DEMO_GLB, hook, MIDLINE, openXray, PNG, resolveAll, serverBones, setMode, sha256, shot, SIDED } from './xray_helpers'

// ANN-67 §B-§D: the reference skeleton with the confirmed region accented, the X-ray plane, toggles and labels.
// The `window.__xray` hooks read the scene (accented ids, plane geometry, camera) and probe rendered pixels.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })

type Rgba = [number, number, number, number]
type Plane = { kind: string; center: [number, number, number]; uAxis: number[]; normal: number[]; width: number; height: number; regionHeight: number; flipped: boolean }
type Probe = { x: number; y: number; rgba: Rgba } | null
const isAccent = ([r, g, b]: Rgba) => r > 150 && r - b > 80 && r > g
const isDimmed = ([r, g, b]: Rgba) => Math.abs(r - b) < 40 && r < 150 && g < 150
const KNEE_L_AP = { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' }
const SIDE_NAME: Record<string, string> = { L: 'left', R: 'right' }

/** True side of the accented bones from their geometry: patient left is +X of the skeleton's midline (the sacrum). */
async function accentedSides(page: Page): Promise<Set<string>> {
  const ids = await hook<string[]>(page, 'accented')
  const mid = (await hook<number[]>(page, 'centreOf', 'sacrum'))[0]
  const out = new Set<string>()
  for (const id of ids) {
    const c = await hook<number[]>(page, 'centreOf', id)
    if (Math.abs(c[0] - mid) > 0.03) out.add(c[0] > mid ? 'L' : 'R')
  }
  return out
}

/** D1: no accent-coloured (highlighted bone) pixel of the 3D view lies under the badge. */
async function badgeClear(page: Page, what = '') {
  const canvas = await page.getByTestId('xray-canvas').boundingBox()
  const badge = (await page.getByTestId('xray-badge').boundingBox())!
  if (!canvas) return
  const n = await hook<number>(page, 'accentPixelsIn', badge.x - canvas.x, badge.y - canvas.y, badge.width, badge.height)
  expect(n, `highlighted bone pixels under the badge ${what}`).toBe(0)
}

test('B1: one reference skeleton (same file every time), no role selector', async ({ page }) => {
  const hashes: string[] = []
  page.on('response', async (r) => {
    if (r.url().endsWith('combined_web.glb')) hashes.push(sha256(await r.body()))
  })
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await openXray(page, { md: { BodyPartExamined: 'CHEST', ViewPosition: 'PA' } })
  await confirmForm(page, {})
  expect(hashes.length).toBeGreaterThanOrEqual(1)
  expect(new Set(hashes)).toEqual(new Set([sha256(fs.readFileSync(DEMO_GLB))]))
  expect(await hook(page, 'structures')).toBe(143)
  await expect(page.getByText(/doctor|clinician|patient view|I am a/i)).toHaveCount(0)
  await expect(page.getByRole('radio', { name: /doctor|patient/i })).toHaveCount(0)
  await expect(page.locator('select option', { hasText: /doctor|patient/i })).toHaveCount(0)
  await shot(page, 'b1_chest_pa.png')
})

test('B2: camera on the region; region bones accented, the rest dimmed to about 25 % (pixel probe)', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await setMode(page, 'Side by side') // no plane in front of the bones for the probe
  const cam = await hook<{ position: number[]; target: number[] }>(page, 'camera')
  const femur = await hook<number[]>(page, 'centreOf', 'femur_left')
  const tibia = await hook<number[]>(page, 'centreOf', 'tibia_left')
  // the camera looks at the knee (between the femur and tibia centres), from the front
  expect(cam.target[1]).toBeLessThan(femur[1])
  expect(cam.target[1]).toBeGreaterThan(tibia[1])
  expect(cam.position[2]).toBeGreaterThan(cam.target[2])
  const accent = await hook<Probe>(page, 'probe', 'patella_left')
  expect(accent, 'patella_left visible').not.toBeNull()
  expect(isAccent(accent!.rgba), `accent pixel ${accent!.rgba}`).toBe(true)
  const dim = await hook<Probe>(page, 'probe', 'tibia_right')
  expect(dim, 'tibia_right visible').not.toBeNull()
  expect(isDimmed(dim!.rgba), `dimmed pixel ${dim!.rgba}`).toBe(true)
  expect(await hook(page, 'opacityOf', 'patella_left')).toBe(1)
  expect(await hook(page, 'opacityOf', 'tibia_right')).toBe(0.25)
  expect(await hook(page, 'opacityOf', 'humerus_left')).toBe(0.25)
  await shot(page, 'b2_knee_left_probe.png')
})

test('B3 + D1 + F1: every region and side accents the right bones (screenshot gallery)', async ({ page }) => {
  test.setTimeout(600_000)
  const rows: [string, string | null][] = [...SIDED.flatMap((r) => ['L', 'R', 'B'].map((s) => [r, s] as [string, string])), ...MIDLINE.map((r) => [r, null] as [string, null])]
  const expected = serverBones(rows)
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await setMode(page, 'Side by side')
  for (const [i, [region, side]] of rows.entries()) {
    await changeTo(page, region, side, 'AP')
    await expect.poll(() => hook<string[]>(page, 'accented'), { message: `${region} ${side}` }).toEqual(expected[i])
    if (region === 'spine_lumbar') expect(expected[i]).toContain('vertebra_l6')
    await expect(page.getByTestId('xray-badge')).toBeVisible()
    await badgeClear(page, `${region} ${side}`)
    if (region === 'elbow') await expect(page.getByTestId('xray-elbow-note')).toHaveText("The reference model's elbow joint is incomplete. The highlighted area is approximate.")
    else await expect(page.getByTestId('xray-elbow-note')).toHaveCount(0)
    await shot(page, `b3/${region}_${side ?? 'midline'}.png`)
  }
})

test('B4: changing the side after viewing re-highlights at once and is recorded in About', async ({ page }) => {
  const stub = await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await setMode(page, 'Side by side')
  expect(isAccent((await hook<Probe>(page, 'probe', 'patella_left'))!.rgba)).toBe(true)
  await changeTo(page, 'knee', 'R')
  await expect.poll(async () => (await accentedSides(page)).has('R')).toBe(true)
  expect(await accentedSides(page)).toEqual(new Set(['R']))
  expect(isAccent((await hook<Probe>(page, 'probe', 'patella_right'))!.rgba)).toBe(true)
  expect(isAccent((await hook<Probe>(page, 'probe', 'patella_left'))!.rgba)).toBe(false)
  expect(stub.posts.map((p) => p.side)).toEqual(['L', 'R'])
  await page.getByTestId('xray-about-open').click()
  const hist = page.getByTestId('xray-history').getByRole('listitem')
  await expect(hist).toHaveCount(2)
  await expect(hist.nth(0)).toContainText('Knee, Left, AP')
  await expect(hist.nth(0)).toContainText('from the file, confirmed by you')
  await expect(hist.nth(1)).toContainText('Knee, Right, AP')
  await expect(page.getByTestId('xray-chosen-by')).toHaveText('Region chosen by: you')
  await shot(page, 'b4_about_history.png')
})

// B5 guardrail: one fixture per paired region and side. Whatever the form pre-fills from the file, after Confirm the
// highlighted side must be the fixture's true side, checked from the bones' positions, not just their names.
const B5_TERMS: Record<string, string> = { knee: 'KNEE', hip: 'HIP', shoulder: 'SHOULDER', elbow: 'ELBOW', wrist: 'WRIST', hand: 'HAND', ankle: 'ANKLE', foot: 'FOOT' }
const B5 = SIDED.flatMap((region) => ['L', 'R', 'B'].map((side) => ({ region, side, md: { BodyPartExamined: B5_TERMS[region], ViewPosition: 'AP', ImageLaterality: side } })))
const B5_RESOLVED = resolveAll(B5.map((f) => f.md))
const B5_BONES = serverBones(B5.map((f) => [f.region, f.side]))
test.describe('B5 guardrail: the wrong side is never highlighted', () => {
  for (const [i, f] of B5.entries()) {
    test(`b5_${f.region}_${f.side}`, async ({ page }) => {
      const stub = await openXray(page, { md: f.md }, B5_RESOLVED[i])
      await confirmForm(page, {}) // the user accepts the file's side
      expect(stub.posts[0]).toMatchObject({ region: f.region, side: f.side })
      const ids = await hook<string[]>(page, 'accented')
      expect(ids).toEqual(B5_BONES[i])
      const want = f.side === 'B' ? ['left', 'right'] : [SIDE_NAME[f.side]]
      for (const id of ids) expect(want.some((w) => id.endsWith(`_${w}`)), id).toBe(true)
      expect(await accentedSides(page)).toEqual(new Set(f.side === 'B' ? ['L', 'R'] : [f.side]))
    })
  }

  // The user corrects the file's side (on the form, then again after viewing): the highlight follows the confirmed
  // side, never the file's tag. A photo flipped with "Flip image" (P1) keeps the confirmed side too.
  const OTHER: Record<string, string> = { L: 'R', R: 'L' }
  const OVERRIDE = SIDED.flatMap((region) => ['L', 'R'].map((fileSide) => ({ region, fileSide, chosen: OTHER[fileSide], md: { BodyPartExamined: B5_TERMS[region], ViewPosition: 'AP', ImageLaterality: fileSide } })))
  const OVERRIDE_RESOLVED = resolveAll(OVERRIDE.map((f) => f.md))
  for (const [i, f] of OVERRIDE.entries()) {
    test(`b5_${f.region}_file_${f.fileSide}_confirmed_${f.chosen}`, async ({ page }) => {
      const stub = await openXray(page, { md: f.md }, OVERRIDE_RESOLVED[i])
      await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveValue(f.fileSide)
      await confirmForm(page, { side: f.chosen })
      expect(stub.posts[0]).toMatchObject({ region: f.region, side: f.chosen })
      expect(await accentedSides(page)).toEqual(new Set([f.chosen]))
      // changed back after viewing: follows again
      await changeTo(page, f.region, f.fileSide)
      await expect.poll(() => accentedSides(page)).toEqual(new Set([f.fileSide]))
      expect(stub.posts.map((p) => p.side)).toEqual([f.chosen, f.fileSide])
    })
  }

  for (const side of ['L', 'R']) {
    test(`b5_photo_flipped_keeps_side_${side}`, async ({ page }) => {
      await openXray(page, { md: {}, is_photo: true, modality: 'XR', notices: ['phone_photo'], spacing: null })
      await confirmForm(page, { region: 'hand', view: 'PA', side })
      await page.getByRole('button', { name: 'Flip image' }).click()
      await expect.poll(async () => (await hook<Plane>(page, 'plane'))?.flipped).toBe(true)
      expect(await accentedSides(page)).toEqual(new Set([side]))
      // the plane stays in front of the confirmed hand
      const plane = (await hook<Plane>(page, 'plane'))!
      const mid = (await hook<number[]>(page, 'centreOf', 'sacrum'))[0]
      expect(Math.sign(plane.center[0] - mid)).toBe(side === 'L' ? 1 : -1)
    })
  }
})

test('C1: AP plane is coronal, in front of the region, in radiographic orientation', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await page.getByTestId('xray-opacity').fill('1')
  const plane = (await hook<Plane>(page, 'plane'))!
  expect(plane.kind).toBe('coronal')
  expect(plane.normal).toEqual([0, 0, 1])
  const patella = await hook<number[]>(page, 'centreOf', 'patella_left')
  expect(plane.center[2]).toBeGreaterThan(patella[2]) // anterior to the knee
  const cam = await hook<{ position: number[]; target: number[] }>(page, 'camera')
  expect(cam.position[2]).toBeGreaterThan(cam.target[2]) // front camera
  // the red "R" marker on the image's left appears on the patient's right (screen left from the front)
  const red = await hook<{ x: number; count: number } | null>(page, 'centroidOf', [255, 0, 0], 60)
  expect(red?.count ?? 0).toBeGreaterThan(50)
  const centre = await hook<{ x: number }>(page, 'project', plane.center)
  expect(red!.x).toBeLessThan(centre.x)
  const markerWorldX = plane.center[0] - plane.width * 0.39 * plane.uAxis[0] // marker centre at 11 % of the width
  expect(markerWorldX).toBeLessThan(plane.center[0]) // world -X = patient right
  await expect(page.getByTestId('xray-plane-label')).toBeVisible()
  await expect(page.getByTestId('xray-plane-label')).toHaveText('Your X-ray (original image).')
  await shot(page, 'c1_ap_plane.png')
})

test('C2: lateral plane on the confirmed side; "Orientation not verified" and Flip without PatientOrientation', async ({ page }) => {
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'LL', ImageLaterality: 'L' } })
  await confirmForm(page, {})
  await page.getByTestId('xray-opacity').fill('1')
  let plane = (await hook<Plane>(page, 'plane'))!
  expect(plane.kind).toBe('sagittal')
  expect(plane.normal).toEqual([1, 0, 0]) // patient left
  expect(plane.center[0]).toBeGreaterThan((await hook<number[]>(page, 'centreOf', 'femur_left'))[0])
  await expect(page.getByTestId('xray-orientation')).toContainText('Orientation not verified')
  const before = (await hook<{ x: number } | null>(page, 'centroidOf', [255, 0, 0], 60))!
  const centre = await hook<{ x: number }>(page, 'project', plane.center)
  await shot(page, 'c2_lateral_not_verified.png')
  await page.getByTestId('xray-flip').click()
  await expect.poll(async () => (await hook<Plane>(page, 'plane'))!.flipped).toBe(true)
  plane = (await hook<Plane>(page, 'plane'))!
  const after = (await hook<{ x: number } | null>(page, 'centroidOf', [255, 0, 0], 60))!
  expect(Math.sign(before.x - centre.x)).toBe(-Math.sign(after.x - centre.x)) // mirrored
  expect(await hook<string[]>(page, 'accented')).toEqual(['femur_left', 'fibula_left', 'patella_left', 'tibia_left'])
  await shot(page, 'c2_lateral_flipped.png')

  // with PatientOrientation the plane follows the tag and no warning is shown
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'RL', ImageLaterality: 'R', PatientOrientation: 'A\\F' } })
  await confirmForm(page, {})
  plane = (await hook<Plane>(page, 'plane'))!
  expect(plane.normal).toEqual([-1, 0, 0])
  expect(plane.uAxis).toEqual([0, 0, 1])
  await expect(page.getByTestId('xray-orientation')).toHaveCount(0)
  await shot(page, 'c2_lateral_with_orientation.png')
})

for (const view of ['OBL', 'OTHER']) {
  test(`C3: ${view} view has no plane on the body, side by side only`, async ({ page }) => {
    await openXray(page, { md: { BodyPartExamined: 'HAND', ImageLaterality: 'R' } })
    await confirmForm(page, { view })
    expect(await hook(page, 'sceneHasPlane')).toBe(false)
    expect(await hook(page, 'plane')).toBeNull()
    await expect(page.getByRole('radio', { name: 'On body' })).toBeDisabled()
    await expect(page.getByTestId('xray-image-panel')).toBeVisible()
    if (view === 'OBL') await shot(page, 'c3_oblique_side_by_side.png')
  })
}

test('C4: plane height about 1.2 x region height, image aspect kept; no measuring tool', async ({ page }) => {
  for (const spacing of [[0.2, 0.2], [0.1, 0.2]] as [number, number][]) {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await openXray(page, { md: KNEE_L_AP, spacing })
    await confirmForm(page, {})
    const plane = (await hook<Plane>(page, 'plane'))!
    const aspect = (300 * spacing[1]) / (400 * spacing[0])
    expect(Math.abs(plane.width / plane.height / aspect - 1)).toBeLessThan(0.01)
    expect(plane.height / plane.regionHeight).toBeCloseTo(1.2, 3)
  }
  const text = await page.locator('body').innerText()
  expect(text).not.toMatch(/\bmeasur|ruler|true size|\bmm\b|\bcm\b/i)
  await expect(page.getByRole('button', { name: /measur|ruler|distance/i })).toHaveCount(0)
})

test('P6: no crop, rotate or deskew tool in the demo (confirm form and every viewer mode)', async ({ page }) => {
  await openXray(page, { md: {}, is_photo: true, modality: 'XR', notices: ['phone_photo'], spacing: null })
  const noTool = async (where: string) => {
    await expect(page.getByRole('button', { name: /crop|rotat|deskew|straighten/i }), where).toHaveCount(0)
    await expect(page.getByRole('slider', { name: /rotat|angle/i }), where).toHaveCount(0)
    expect(await page.locator('body').innerText(), where).not.toMatch(/\b(crop|rotate|deskew)\b/i)
  }
  await noTool('confirm form')
  await confirmForm(page, { region: 'wrist', view: 'PA', side: 'L' })
  for (const mode of ['On body', 'Side by side', 'X-ray only'] as const) {
    await setMode(page, mode)
    await noTool(mode)
  }
})

test('C5: display toggles; brightness changes the display, never the served file', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  const fileHash = () => page.evaluate(async () => {
    const b = await (await fetch('/r/xray.png', { cache: 'no-store' })).arrayBuffer()
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b))).map((x) => x.toString(16).padStart(2, '0')).join('')
  })
  const h0 = await fileHash()
  expect(h0).toBe(sha256(PNG))
  // On body: plane present, no side panel
  expect(await hook(page, 'sceneHasPlane')).toBe(true)
  await expect(page.getByTestId('xray-image-panel')).toHaveCount(0)
  // opacity
  await page.getByTestId('xray-opacity').fill('1')
  const opaque = (await hook<{ count: number } | null>(page, 'centroidOf', [255, 0, 0], 60))!.count
  await page.getByTestId('xray-opacity').fill('0')
  expect(await hook(page, 'centroidOf', [255, 0, 0], 60)).toBeNull()
  expect(opaque).toBeGreaterThan(50)
  // skeleton show / hide
  await page.getByTestId('xray-skeleton-toggle').uncheck()
  expect(await hook(page, 'probe', 'patella_left')).toBeNull()
  await page.getByTestId('xray-skeleton-toggle').check()
  // side by side: no plane, image panel
  await setMode(page, 'Side by side')
  expect(await hook(page, 'sceneHasPlane')).toBe(false)
  await expect(page.getByTestId('xray-image')).toBeVisible()
  // brightness / contrast: display filter only
  await page.getByTestId('xray-brightness').fill('0.3')
  await page.getByTestId('xray-contrast').fill('1.5')
  await expect(page.getByTestId('xray-image')).toHaveCSS('filter', /brightness\(1\.3\).*contrast\(1\.5\)/)
  expect(await fileHash()).toBe(h0)
  // X-ray only: no 3D view
  await setMode(page, 'X-ray only')
  await expect(page.getByTestId('xray-canvas')).toBeHidden()
  await expect(page.getByTestId('xray-image')).toBeVisible()
  expect(await fileHash()).toBe(h0)
})

test('C6: X-ray only stays legible at 2x zoom', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await setMode(page, 'X-ray only')
  const img = page.getByTestId('xray-image')
  const fit = (await img.boundingBox())!
  await page.getByRole('button', { name: '2×' }).click()
  await expect.poll(async () => (await img.boundingBox())!.width).toBeGreaterThan(fit.width * 1.9)
  // the full display PNG is shown, never a downscaled copy
  expect(await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(300)
  await shot(page, 'c6_xray_only_2x.png')
})

test('C7: at phone width the side-by-side view stacks vertically', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  await setMode(page, 'Side by side')
  const view3d = (await page.getByTestId('xray-canvas').boundingBox())!
  const image = (await page.getByTestId('xray-image-panel').boundingBox())!
  expect(image.y).toBeGreaterThanOrEqual(view3d.y + view3d.height - 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  await badgeClear(page)
  await shot(page, 'c7_phone_side_by_side.png')
  const ms = await page.evaluate(() => (window as unknown as { __xrayReadyMs?: number }).__xrayReadyMs ?? null)
  test.info().annotations.push({ type: 'first render (ms, CI software GL)', description: String(ms) })
})

test('D1-D4, D6: badge, sub-line, plane label, About and adult note in every mode', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  const badge = page.getByTestId('xray-badge')
  for (const mode of ['On body', 'Side by side', 'X-ray only'] as const) {
    await setMode(page, mode)
    await expect(badge, mode).toBeVisible()
    await expect(badge).toHaveText('Reference anatomy, not your bones.')
    await expect(page.getByTestId('xray-subline')).toHaveText('This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show your bones, their shape, size or any injury.')
    await expect(page.getByTestId('xray-adult-note')).toHaveText("The reference skeleton is an adult. Children's bones look different on X-rays.")
    if (mode !== 'X-ray only') await expect(page.getByText('Your X-ray (original image).', { exact: true }).locator('visible=true')).toHaveCount(1)
    // top-left of the view
    const stage = (await page.locator('.xv-stage').boundingBox())!
    const b = (await badge.boundingBox())!
    expect(b.x - stage.x).toBeLessThan(20)
    expect(b.y - stage.y).toBeLessThan(20)
  }
  await setMode(page, 'Side by side')
  await expect(page.getByTestId('xray-image-panel').locator('figcaption')).toHaveText('Your X-ray (original image).')
  // solid dark chip, contrast >= 4.5:1, no animation, no close control
  const style = await badge.evaluate((el) => {
    const s = getComputedStyle(el)
    return { bg: s.backgroundColor, fg: s.color, anim: s.animationName, children: el.querySelectorAll('button, [aria-label*="close" i]').length }
  })
  const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)
  const lum = (c: number[]) => {
    const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const [l1, l2] = [lum(rgb(style.fg)), lum(rgb(style.bg))]
  expect((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toBeGreaterThanOrEqual(4.5)
  expect(lum(rgb(style.bg))).toBeLessThan(0.05)
  expect(style.anim).toBe('none')
  expect(style.children).toBe(0)
  await expect(page.getByRole('button', { name: /close|dismiss|hide badge/i })).toHaveCount(0)

  // "female" only inside About
  expect((await page.locator('body').innerText()).toLowerCase()).not.toContain('female')
  await badge.click() // the badge opens About
  const about = page.getByTestId('xray-about')
  await expect(about).toBeVisible()
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton', 'SOURCE.txt'), 'utf8')
  for (const line of source.split('\n').filter((l) => l.trim())) await expect(page.getByTestId('xray-source')).toContainText(line.trim())
  for (const s of ['BoneHub', '10.57967/hf/10464', '10.1038/s41597-022-01905-2', 'National Library of Medicine (NLM)', 'converted and decimated', 'female subject, Visible Human'])
    await expect(about).toContainText(s)
  await expect(page.getByTestId('xray-chosen-by')).toHaveText('Region chosen by: from the file, confirmed by you')
  const outside = await page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement
    clone.querySelector('[data-testid="xray-about"]')?.remove()
    return clone.innerText ?? clone.textContent ?? ''
  })
  expect(outside.toLowerCase()).not.toContain('female')
  expect(outside.toLowerCase()).not.toContain('visible human')
  await shot(page, 'd4_about.png')
  await page.keyboard.press('Escape')
  await expect(about).toHaveCount(0)
})

test('P1: a photo shows "Orientation not checked" and Flip image on every plane view; Flip moves only the image', async ({ page }) => {
  for (const view of ['AP', 'LAT']) {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    const stub = await openXray(page, { md: {}, is_photo: true, modality: 'XR', notices: ['phone_photo'], spacing: null })
    await confirmForm(page, { region: 'wrist', view, side: 'R' })
    const note = page.getByTestId('xray-orientation')
    await expect(note).toContainText('Orientation not checked. If left and right look swapped, tap Flip.')
    await expect(page.getByRole('button', { name: 'Flip image' })).toBeVisible()
    const before = await hook<string[]>(page, 'accented')
    await page.getByRole('button', { name: 'Flip image' }).click()
    await expect.poll(async () => (await hook<Plane>(page, 'plane'))?.flipped).toBe(true)
    expect(await hook<string[]>(page, 'accented')).toEqual(before)
    expect(await accentedSides(page)).toEqual(new Set(['R']))
    expect(stub.posts.at(-1)).toMatchObject({ region: 'wrist', side: 'R', flipped: true })
    await setMode(page, 'Side by side')
    await expect(page.getByTestId('xray-image')).toHaveCSS('transform', /matrix\(-1/)
    await shot(page, `p1_photo_${view.toLowerCase()}_flipped.png`)
  }
})

test('axe passes on the viewer in every mode', async ({ page }) => {
  await openXray(page, { md: KNEE_L_AP })
  await confirmForm(page, {})
  for (const mode of ['On body', 'Side by side', 'X-ray only'] as const) {
    await setMode(page, mode)
    expect(await axe(page), mode).toEqual([])
  }
  await page.getByTestId('xray-badge').click()
  expect(await axe(page)).toEqual([])
})
