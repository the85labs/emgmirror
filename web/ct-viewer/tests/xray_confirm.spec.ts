import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { shot } from './e2e/server'
import { loadXrayFixture, openXrayFixture } from './xrayHelpers'

// ANN-67 X4: the confirm form (ACs A1–A6, E1–E4, E10 notes). Fixtures are generated from the server code
// (scripts/make_xray_web_fixtures.py; the x4_* prefills are the real ANN-66 resolver output). Synthetic images only.
// Test names start with the AC id; [SS] tests save test-results/<ac_id>.png for the evidence pack.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

const COPY = {
  e1: "We couldn't tell which part of the body this X-ray shows. Please choose it.",
  e2: "We can't place this type of X-ray on the 3D body yet. You can still view the image.",
  e3: 'Which side is this X-ray of?',
  e4: (file: string, user: string) => `The file says ${file}, but you chose ${user}. Which is correct?`,
  e10: 'This image may have names or details printed on it.',
  e9: 'Photos of X-ray films can be distorted.',
}
const SIDED = ['knee', 'hip', 'shoulder', 'elbow', 'wrist', 'hand', 'ankle', 'foot']
const MIDLINE = ['pelvis', 'spine_cervical', 'spine_thoracic', 'spine_lumbar', 'chest']
const NONE = '__none__'

const form = (page: Page) => page.getByTestId('xray-confirm-form')
const region = (page: Page) => page.getByTestId('confirm-region')
const view = (page: Page) => page.getByTestId('confirm-view')
const sideGroup = (page: Page) => page.getByTestId('confirm-side')
const submit = (page: Page) => page.getByTestId('confirm-submit')
const locked = (page: Page) => expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'true')

function trackErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  return errors
}

test('a1_form: thumbnail, the 13 body areas from the manifest, View and Side', async ({ page }) => {
  const errors = trackErrors(page)
  const job = await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(form(page)).toBeVisible()
  const thumb = page.getByTestId('xray-thumbnail')
  await expect(thumb).toBeVisible()
  await expect.poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(832)

  const options = await region(page).locator('option').evaluateAll((els) => els.map((e) => ({ value: (e as HTMLOptionElement).value, text: e.textContent })))
  const areas = options.filter((o) => o.value !== '' && o.value !== NONE)
  expect(areas).toEqual(job.manifest.regions.map((r: { id: string; display: string }) => ({ value: r.id, text: r.display })))
  expect(areas).toHaveLength(13)
  expect(await view(page).locator('option:not([value=""])').allTextContents()).toEqual(['AP', 'PA', 'Lateral', 'Oblique', 'Other'])
  await expect(sideGroup(page).getByRole('radio')).toHaveCount(3)
  for (const name of ['Left', 'Right', 'Both']) await expect(sideGroup(page).getByRole('radio', { name })).toBeVisible()
  await shot(page, 'a1_form')
  expect(errors).toEqual([])
})

test('a2_side_visibility: Side only for the 8 sided regions, hidden for pelvis, spine and chest', async ({ page }) => {
  const cat = loadXrayFixture('regions_catalogue')
  expect(cat.filter((r: { laterality: string }) => r.laterality === 'required').map((r: { id: string }) => r.id).sort()).toEqual([...SIDED].sort())
  await openXrayFixture(page, 'x4_e1_png')
  for (const id of SIDED) {
    await region(page).selectOption(id)
    await expect(sideGroup(page), id).toBeVisible()
  }
  for (const id of [...MIDLINE, NONE]) {
    await region(page).selectOption(id)
    await expect(sideGroup(page), id).toHaveCount(0)
  }
})

test('a2_side_visibility: a midline region read from the file has no Side and can be confirmed', async ({ page }) => {
  const job = await openXrayFixture(page, 'x4_a2_lumbar')
  await expect(region(page)).toHaveValue('spine_lumbar')
  await expect(sideGroup(page)).toHaveCount(0)
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'spine_lumbar', view: 'LAT', side: null }])
})

test('a3_suggestion: a description-only file stays empty and offers a suggestion', async ({ page }) => {
  const job = await openXrayFixture(page, 'x4_a3_suggestion')
  await expect(region(page)).toHaveValue('')
  await expect(view(page)).toHaveValue('')
  await expect(sideGroup(page)).toHaveCount(0)
  await expect(submit(page)).toBeDisabled()
  await expect(page.getByTestId('xray-suggestion')).toContainText("The file's description suggests: Knee, Lateral, Right.")
  await expect(page.getByText('from the file')).toHaveCount(0)
  await shot(page, 'a3_suggestion')

  await page.getByRole('button', { name: 'Use this suggestion' }).click()
  await expect(region(page)).toHaveValue('knee')
  await expect(view(page)).toHaveValue('LAT')
  await expect(sideGroup(page).getByRole('radio', { name: 'Right' })).toBeChecked()
  await expect(page.getByText('from the file')).toHaveCount(0) // a suggestion is never a file value
  await locked(page)
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'LAT', side: 'R' }])
})

test('a3_suggestion: values read from tags carry the "from the file" tag', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(page.getByTestId('from-file-region')).toHaveText('from the file')
  await expect(page.getByTestId('from-file-view')).toHaveText('from the file')
  await expect(page.getByTestId('from-file-side')).toHaveText('from the file')
  await sideGroup(page).getByRole('radio', { name: 'Right' }).check()
  await expect(page.getByTestId('from-file-side')).toHaveCount(0) // the user's value is not the file's
})

for (const fixture of ['x4_e3_knee_no_side', 'x4_e3_knee_u']) {
  test(`a4_no_default_side: ${fixture} starts with Side empty and required`, async ({ page }) => {
    await openXrayFixture(page, fixture)
    await expect(region(page)).toHaveValue('knee')
    await expect(sideGroup(page)).toBeVisible()
    for (const name of ['Left', 'Right', 'Both']) await expect(sideGroup(page).getByRole('radio', { name })).not.toBeChecked()
    await expect(sideGroup(page)).toHaveAttribute('aria-required', 'true')
    await expect(submit(page)).toBeDisabled()
  })
}

test('a5_locked: no 3D view before Confirm, even with every field pre-filled', async ({ page }) => {
  const errors = trackErrors(page)
  const job = await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(submit(page)).toBeEnabled()
  await page.waitForTimeout(1500) // give a wrongly unlocked view time to appear
  await locked(page)
  await expect(page.getByTestId('xray-skeleton')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { __xrayDebug?: unknown }).__xrayDebug)).toBeUndefined()
  expect(job.confirms).toEqual([])
  expect(job.writes).toEqual([])

  await submit(page).click()
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'false')
  expect(job.confirms).toEqual([{ region: 'knee', view: 'AP', side: 'L' }])
  await expect(form(page)).toHaveCount(0)
  expect(errors).toEqual([])
})

test('a6_a11y: the form can be completed with the keyboard only, and every control is named', async ({ page }) => {
  const job = await openXrayFixture(page, 'x4_e1_png')
  // every form control has an accessible name and the form a heading
  await expect(form(page)).toHaveAccessibleName('Check your X-ray details')
  await expect(page.getByRole('combobox', { name: /Body area/ })).toBeVisible()
  await expect(page.getByRole('combobox', { name: /View/ })).toBeVisible()

  // keyboard only: Tab to Body area, pick with the arrow keys, then View, Side and Confirm
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  for (let i = 0; i < 20 && !(await region(page).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('ArrowDown') // the first body area (Knee)
  await expect(region(page)).toHaveValue('knee')
  await page.keyboard.press('Tab')
  await expect(view(page)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(view(page)).toHaveValue('AP')
  await page.keyboard.press('Tab')
  const left = sideGroup(page).getByRole('radio', { name: 'Left' })
  await expect(left).toBeFocused()
  await page.keyboard.press('Space')
  await expect(left).toBeChecked()
  await expect(sideGroup(page)).toHaveAccessibleName(/Side/)
  await page.keyboard.press('Tab')
  await expect(submit(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'AP', side: 'L' }])
})

/**
 * AC A6 "axe checks pass": axe-core (WCAG 2.0/2.1 A and AA rules, plus the best-practice rules) over the whole page.
 * Returns a short description of every violation so a failure says what to fix; [] means pass.
 */
async function axeViolations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze()
  return result.violations.map((v) => `${v.id} (${v.impact}): ${v.help} | ${v.nodes.map((n) => n.target.join(' ')).join(' ; ')}`)
}

test('a6_a11y: self-test, axe does catch a seeded violation (so an empty result means something)', async ({ page }) => {
  await openXrayFixture(page, 'x4_e1_png')
  await expect(form(page)).toBeVisible()
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<ul role="note"><li>seeded</li></ul><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">') // a mis-roled list and an image with no alt
  })
  const found = await axeViolations(page)
  expect(found.join('\n')).toMatch(/image-alt/)
  expect(found.join('\n')).toMatch(/listitem|aria-allowed-role/)
})

test('a6_a11y: axe finds no violations on the empty form (a phone photo)', async ({ page }) => {
  await openXrayFixture(page, 'x4_e1_png')
  await expect(form(page)).toBeVisible()
  expect(await axeViolations(page)).toEqual([])
})

test('a6_a11y: axe finds no violations on a pre-filled form and after the user changes it', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(form(page)).toBeVisible()
  expect(await axeViolations(page), 'pre-filled').toEqual([])
  await sideGroup(page).getByRole('radio', { name: 'Right' }).check() // shows the E4 question
  await expect(page.getByTestId('xray-e4')).toBeVisible()
  expect(await axeViolations(page), 'after choosing the other side').toEqual([])
})

test('a6_a11y: axe finds no violations with the E1, E3, E4 and suggestion messages showing', async ({ page }) => {
  for (const fixture of ['x4_a3_suggestion', 'x4_e3_knee_no_side', 'knee_lat_side_conflict', 'x4_e2_skull']) {
    await openXrayFixture(page, fixture)
    await expect(form(page), fixture).toBeVisible()
    if (fixture === 'x4_a3_suggestion') await page.getByRole('button', { name: 'Use this suggestion' }).click()
    if (fixture === 'knee_lat_side_conflict') await sideGroup(page).getByRole('radio', { name: 'Right' }).check()
    expect(await axeViolations(page), fixture).toEqual([])
  }
})

test('a6_a11y: axe finds no violations at phone width, and with a server error shown', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openXrayFixture(page, 'x4_e1_png')
  await expect(form(page)).toBeVisible()
  expect(await axeViolations(page), 'phone, empty').toEqual([])
  await page.route('**/api/jobs/*/xray/*', (r) => r.fulfill({ status: 400, json: { detail: 'Which side is this X-ray of?' } }))
  await region(page).selectOption('chest')
  await view(page).selectOption('PA')
  await submit(page).click()
  await expect(page.getByTestId('xray-confirm-error')).toBeVisible()
  expect(await axeViolations(page), 'phone, with an error').toEqual([])
})

test('e1_unknown_region: PNG without metadata and DICOM EXTREMITY ask for the body area', async ({ page }) => {
  for (const fixture of ['x4_e1_extremity', 'x4_e1_png']) {
    await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-e1')).toHaveText(COPY.e1)
    await expect(region(page)).toHaveValue('')
    await expect(region(page)).toHaveAttribute('aria-invalid', 'true')
    await expect(submit(page)).toBeDisabled()
    await locked(page)
  }
  await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e9) // the PNG: photo note before display (E9)
  await shot(page, 'e1_unknown_region')
})

for (const [fixture, fileView] of [['x4_e2_skull', 'PA'], ['x4_e2_abdomen', 'AP']] as const) {
  test(`e2_out_of_mvp: ${fixture} is confirmed as "None of these" and shown side by side`, async ({ page }) => {
    const job = await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-e2')).toHaveText(COPY.e2)
    await expect(region(page)).toHaveValue(NONE)
    await expect(view(page)).toHaveValue(fileView)
    await expect(sideGroup(page)).toHaveCount(0)
    if (fixture === 'x4_e2_skull') await shot(page, 'e2_out_of_mvp')
    await submit(page).click()
    await expect.poll(() => job.confirms).toEqual([{ region: null, view: fileView, side: null }])
    expect(job.manifest.images[0].confirmed.placement).toBe('side_by_side')
    expect(job.manifest.images[0].highlight.bones).toEqual([])
  })
}

test('e3_side_missing: a knee without laterality needs a side before Confirm', async ({ page }) => {
  const job = await openXrayFixture(page, 'x4_e3_knee_no_side')
  await expect(page.getByTestId('xray-e3')).toHaveText(COPY.e3)
  await expect(submit(page)).toBeDisabled()
  await shot(page, 'e3_side_missing')
  await sideGroup(page).getByRole('radio', { name: 'Left' }).check()
  await expect(page.getByTestId('xray-e3')).toHaveCount(0)
  await expect(submit(page)).toBeEnabled()
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'AP', side: 'L' }])
})

test('e4_side_conflict: disagreeing tags show both values, none pre-selected; the choice is sent', async ({ page }) => {
  const job = await openXrayFixture(page, 'knee_lat_side_conflict')
  await expect(page.getByTestId('xray-e4-tags')).toHaveText('The file has two different sides: Left and Right.')
  for (const name of ['Left', 'Right', 'Both']) await expect(sideGroup(page).getByRole('radio', { name })).not.toBeChecked()
  await expect(submit(page)).toBeDisabled()
  await sideGroup(page).getByRole('radio', { name: 'Right' }).check()
  await expect(page.getByTestId('xray-e4')).toHaveText(COPY.e4('Left', 'Right'))
  await shot(page, 'e4_side_conflict')
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'LAT', side: 'R' }])
})

test('e4_side_conflict: overriding the side read from the file asks which is correct', async ({ page }) => {
  const job = await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(page.getByTestId('xray-e4')).toHaveCount(0)
  await sideGroup(page).getByRole('radio', { name: 'Right' }).check()
  await expect(page.getByTestId('xray-e4')).toHaveText(COPY.e4('Left', 'Right'))
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'AP', side: 'R' }])
})

test('e10_burned_in: the printed-details note is shown on the form, before the image is displayed', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(page.getByTestId('xray-confirm-notes')).toContainText(COPY.e10)
  await locked(page)
  await shot(page, 'e10_burned_in_form')
})

test('confirm errors from the server are shown and the form stays usable', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap_unconfirmed')
  await page.route('**/api/jobs/*/xray/*', (r) => r.fulfill({ status: 400, json: { detail: 'Which side is this X-ray of?' } }))
  await submit(page).click()
  await expect(page.getByTestId('xray-confirm-error')).toHaveText('Which side is this X-ray of?')
  await locked(page)
  await expect(submit(page)).toBeEnabled()
})

test('a1_form_phone: at 390 x 844 the form is usable, the thumbnail is visible and Confirm is reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const job = await openXrayFixture(page, 'x4_e1_png') // an empty form, like a phone photo
  await expect(form(page)).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no sideways scroll').toBeLessThanOrEqual(0)

  const thumb = page.getByTestId('xray-thumbnail')
  await expect.poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const tb = (await thumb.boundingBox())!
  expect(tb.x).toBeGreaterThanOrEqual(0)
  expect(tb.x + tb.width).toBeLessThanOrEqual(390)
  expect(tb.height, 'the thumbnail leaves room for the fields').toBeLessThanOrEqual(300)

  // fingers, not a mouse: every control is at least 44 px tall
  await region(page).selectOption('knee')
  await view(page).selectOption('AP')
  const targets = [region(page), view(page), ...(await sideGroup(page).locator('label').all()), submit(page)]
  for (const t of targets) expect((await t.boundingBox())!.height, await t.evaluate((el) => el.outerHTML.slice(0, 60))).toBeGreaterThanOrEqual(44)

  await sideGroup(page).getByRole('radio', { name: 'Left' }).check()
  await submit(page).scrollIntoViewIfNeeded()
  const sb = (await submit(page).boundingBox())!
  expect(sb.y + sb.height, 'Confirm can be scrolled fully into view').toBeLessThanOrEqual(844)
  expect(sb.x + sb.width).toBeLessThanOrEqual(390)
  await shot(page, 'a1_form_phone')
  await submit(page).click()
  await expect.poll(() => job.confirms).toEqual([{ region: 'knee', view: 'AP', side: 'L' }])
})

test('phone width: the form stacks and still fits', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await openXrayFixture(page, 'knee_lat_side_conflict')
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  await expect(submit(page)).toBeVisible()
})
