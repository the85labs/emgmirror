import { expect, test } from '@playwright/test'
import { axe, MIDLINE, openXray, shot, SIDED, VOCAB } from './xray_helpers'

// ANN-67 §A: the confirm form after an X-ray upload. API and result folder are stubbed; images are synthetic.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })

test('A1: thumbnail, the 13 body areas from the vocabulary file, the 5 views and the 3 sides', async ({ page }) => {
  await openXray(page, { md: {} })
  const thumb = page.getByTestId('xray-thumb')
  await expect(thumb).toBeVisible()
  await expect.poll(() => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(300)
  const regions = await page.getByTestId('xray-region').locator('option').evaluateAll((os) => os.map((o) => [(o as HTMLOptionElement).value, o.textContent]))
  expect(regions.slice(1)).toEqual(VOCAB.regions.map((r) => [r.id, r.name])) // GET /api/xray/regions
  expect(regions).toHaveLength(14) // "Choose…" + exactly 13
  const views = await page.getByTestId('xray-view').locator('option').allTextContents()
  expect(views.slice(1)).toEqual(['AP', 'PA', 'Lateral', 'Oblique', 'Other'])
  await page.getByTestId('xray-region').selectOption('knee')
  await expect(page.getByTestId('xray-side').getByRole('radio')).toHaveCount(3)
  await expect(page.getByTestId('xray-side')).toContainText('Left')
  await expect(page.getByTestId('xray-side')).toContainText('Right')
  await expect(page.getByTestId('xray-side')).toContainText('Both')
  await shot(page, 'a1_confirm_form.png')
})

test('A2: Side is shown only for the 8 paired regions', async ({ page }) => {
  await openXray(page, { md: {} })
  for (const id of SIDED) {
    await page.getByTestId('xray-region').selectOption(id)
    await expect(page.getByTestId('xray-side'), id).toBeVisible()
  }
  for (const id of MIDLINE) {
    await page.getByTestId('xray-region').selectOption(id)
    await expect(page.getByTestId('xray-side'), id).toHaveCount(0)
  }
  expect(SIDED).toHaveLength(8)
  expect(MIDLINE.sort()).toEqual(['chest', 'pelvis', 'spine_cervical', 'spine_lumbar', 'spine_thoracic'])
})

test('A3: values from the file carry "from the file"; free text is a suggestion only', async ({ page }) => {
  await openXray(page, { md: { SeriesDescription: 'KNEE LAT RT' } })
  await expect(page.getByTestId('xray-region')).toHaveValue('')
  await expect(page.getByTestId('xray-view')).toHaveValue('')
  await expect(page.getByTestId('xray-side')).toHaveCount(0)
  await expect(page.getByTestId('xray-suggestion')).toContainText('Knee, Lateral, Right')
  await expect(page.getByText('from the file')).toHaveCount(0)
  await shot(page, 'a3_suggestion_only.png')
  await page.getByTestId('xray-region').selectOption('knee')
  await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(page.getByTestId('xray-confirm')).toBeDisabled()

  // a DICOM with tags: each pre-filled field is tagged; changing it removes the tag
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' } })
  await expect(page.getByTestId('xray-region')).toHaveValue('knee')
  await expect(page.getByTestId('xray-view')).toHaveValue('AP')
  await expect(page.getByTestId('xray-side').getByRole('radio', { name: /^Left/ })).toBeChecked()
  await expect(page.locator('.xc-tag')).toHaveCount(3)
  await page.getByTestId('xray-view').selectOption('PA')
  await expect(page.locator('.xc-tag')).toHaveCount(2)
})

for (const [name, md] of [
  ['missing laterality', { BodyPartExamined: 'KNEE', ViewPosition: 'AP' }],
  ['laterality U', { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'U' }],
] as const) {
  test(`A4: no default side (${name})`, async ({ page }) => {
    await openXray(page, { md })
    await expect(page.getByTestId('xray-region')).toHaveValue('knee')
    await expect(page.getByTestId('xray-side')).toBeVisible()
    await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveCount(0)
    await expect(page.getByTestId('xray-side')).toHaveAttribute('aria-required', 'true')
    await expect(page.getByTestId('xray-confirm')).toBeDisabled()
  })
}

test('A5: the 3D view stays locked until Confirm, even when every field is pre-filled', async ({ page }) => {
  const stub = await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' } })
  await expect(page.getByTestId('xray-confirm')).toBeEnabled()
  await page.waitForTimeout(1500)
  await expect(page.getByTestId('xray-viewer')).toHaveCount(0)
  await expect(page.locator('canvas')).toHaveCount(0)
  expect(stub.glbRequests).toBe(0) // the skeleton is not even loaded
  expect(await page.evaluate(() => 'xray' in window || '__xray' in window)).toBe(false)
  await page.getByTestId('xray-confirm').click()
  await expect(page.getByTestId('xray-viewer')).toBeVisible()
  expect(stub.posts).toEqual([{ region: 'knee', view: 'AP', side: 'L', flipped: false }])
})

test('A6: axe passes and the form can be completed with the keyboard only', async ({ page }) => {
  const stub = await openXray(page, { md: {} })
  expect(await axe(page)).toEqual([])
  await page.getByTestId('xray-region').focus()
  await page.keyboard.type('Wrist')
  await expect(page.getByTestId('xray-region')).toHaveValue('wrist')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('xray-view')).toBeFocused()
  await page.keyboard.type('PA')
  await expect(page.getByTestId('xray-view')).toHaveValue('PA')
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowRight') // into the side radios: the first arrow selects
  await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveCount(1)
  const side = await page.getByTestId('xray-side').getByRole('radio', { checked: true }).inputValue()
  expect(['L', 'R', 'B']).toContain(side)
  expect(await axe(page)).toEqual([])
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('xray-confirm')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('xray-viewer')).toBeVisible()
  expect(stub.posts[0]).toMatchObject({ region: 'wrist', view: 'PA', side })
  expect(await axe(page)).toEqual([])
})

test('A1 at phone width: the confirm form stacks (thumbnail above the fields), no sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP' } })
  const thumb = (await page.getByTestId('xray-thumb').boundingBox())!
  const region = (await page.getByTestId('xray-region').boundingBox())!
  expect(region.y).toBeGreaterThanOrEqual(thumb.y + thumb.height - 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  expect(await axe(page)).toEqual([])
  await shot(page, 'a1_confirm_form_phone.png')
})

test('the body areas come from GET /api/xray/regions; a failed load can be retried', async ({ page }) => {
  const stub = await openXray(page, { md: {} }, undefined, { vocabFailures: 1 })
  await expect(page.getByTestId('xray-vocab-failed')).toContainText('The list of body areas could not be loaded. Please try again.')
  await expect(page.getByTestId('xray-confirm-form')).toHaveCount(0)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible()
  await expect(page.getByTestId('xray-region').locator('option')).toHaveCount(14)
  expect(stub.vocabRequests).toBe(2)
})

test('a reload after Confirm reopens the confirmed view with its history (manifest xray.confirmed)', async ({ page }) => {
  const confirmed = { region: 'knee', view: 'AP', side: 'R', flipped: false, by: 'user', at: '2026-12-06T10:01:00Z' }
  const first = { ...confirmed, side: 'L', by: 'file_confirmed', at: '2026-12-06T10:00:00Z' }
  const stub = await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' } })
  Object.assign(stub.manifest.xray as object, { confirmed })
  stub.manifest.intake = { kind: 'xray_2d', xray_confirmed: confirmed, xray_confirm_history: [first, confirmed] }
  await page.reload()
  await expect(page.getByTestId('xray-viewer')).toBeVisible()
  await expect(page.getByTestId('xray-confirm-form')).toHaveCount(0)
  await page.getByTestId('xray-about-open').click()
  const hist = page.getByTestId('xray-history').getByRole('listitem')
  await expect(hist).toHaveCount(2)
  await expect(hist.nth(0)).toContainText('Knee, Left, AP')
  await expect(hist.nth(1)).toContainText('Knee, Right, AP')
  await expect(page.getByTestId('xray-chosen-by')).toHaveText('Region chosen by: you')
  expect(stub.posts).toEqual([]) // nothing re-sent
})
