import { expect, test, type Page } from '@playwright/test'
import { acceptNotice } from './helpers'
import { confirmForm, hook, JOB, openXray, PNG, shot } from './xray_helpers'

// ANN-67 §E: failure and edge states, one named test each, with a screenshot in test-results/ann-67/. States that
// depend on server behaviour use stubbed API responses in the server's contract shape (manifest notices, or a failed
// job with error_class "input_refused" and the E-copy as its message).

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } })

const COPY = {
  e1: "We couldn't tell which part of the body this X-ray shows. Please choose it.",
  e2: "We can't place this type of X-ray on the 3D body yet. You can still view the image.",
  e3: 'Which side is this X-ray of?',
  e5: 'This looks like a CT or MRI scan, not an X-ray.',
  e6: 'This file has several frames; showing the first.',
  e7: 'This is a raw detector image and may look washed out.',
  e8: "We couldn't read the image in this file.",
  e9: 'Photos of X-ray films can be distorted.',
  e10: 'This image may have names or details printed on it.',
  e11: 'One X-ray at a time for now. Upload the next one after this.',
  heic: "iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it again.",
}

async function lockedBeforeConfirm(page: Page) {
  await expect(page.getByTestId('xray-viewer')).toHaveCount(0)
  await expect(page.locator('canvas')).toHaveCount(0)
}

/** A job the server refused (ANN-29 classified failure): the viewer shows the message, no Retry, no 3D view. */
async function refusedJob(page: Page, message: string) {
  await page.route(`**/api/jobs/${JOB}`, (r) =>
    r.fulfill({ json: { state: 'failed', step: 'reading', error: message, error_class: 'input_refused', action: 'Upload a different series.', retryable: false } }),
  )
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => r.fulfill({ status: 404, body: '' }))
  await page.goto(`./?result=/r/&job=${JOB}`)
  const panel = page.getByTestId('job-failed')
  await expect(panel).toHaveAttribute('data-error-class', 'input_refused')
  await expect(page.getByTestId('job-error')).toHaveText(message)
  await expect(panel.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  // the X-ray message says what to do: no CT "Upload a different series" wording
  await expect(panel).not.toContainText('Suggested:')
  await expect(panel.getByRole('link', { name: 'Upload another X-ray' })).toBeVisible()
  await expect(page.getByTestId('xray-result')).toHaveCount(0)
  await expect(page.getByTestId('xray-canvas')).toHaveCount(0)
  // Demo 003: shown in the X-ray frame, never in the CT viewer's
  await expect(page.getByTestId('xray-failed')).toBeVisible()
  await expect(page.locator('.topbar, footer.notice')).toHaveCount(0)
}

async function chooseFiles(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const jobs: string[] = []
  await page.route('**/api/jobs?**', (r) => {
    jobs.push(r.request().url())
    return r.fulfill({ json: { job: JOB } })
  })
  await page.goto('./')
  await acceptNotice(page) // ANN-77: the file picker is behind the notice
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles(files)
  return jobs
}

test('e1_unknown_region', async ({ page }) => {
  for (const [name, md] of [['png', {}], ['extremity', { BodyPartExamined: 'EXTREMITY', ViewPosition: 'AP' }]] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await openXray(page, { md })
    await expect(page.getByTestId('xray-region')).toHaveValue('')
    await expect(page.getByTestId('xray-region')).toHaveAttribute('aria-required', 'true')
    await expect(page.getByTestId('xray-e1')).toHaveText(COPY.e1)
    await expect(page.getByTestId('xray-confirm')).toBeDisabled()
    await lockedBeforeConfirm(page) // nothing highlighted
    await shot(page, `e1_unknown_region_${name}.png`)
  }
})

test('e2_out_of_mvp', async ({ page }) => {
  for (const term of ['SKULL', 'ABDOMEN']) {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    const stub = await openXray(page, { md: { BodyPartExamined: term, ViewPosition: 'AP' } })
    await expect(page.getByTestId('xray-e2')).toHaveText(COPY.e2)
    await page.getByTestId('xray-view-only').click()
    await expect(page.getByTestId('xray-viewer')).toBeVisible()
    await page.waitForFunction(() => (window as unknown as { __xray?: { ready: boolean } }).__xray?.ready === true)
    expect(await hook(page, 'accented')).toEqual([]) // no bones highlighted
    expect(await hook(page, 'opacityOf', 'femur_left')).toBe(1) // nothing dimmed either
    expect(await hook(page, 'sceneHasPlane')).toBe(false)
    await expect(page.getByRole('radio', { name: 'Side by side' })).toBeChecked()
    await expect(page.getByRole('radio', { name: 'On body' })).toBeDisabled()
    await expect(page.getByTestId('xray-image')).toBeVisible()
    await expect(page.getByTestId('xray-e2-viewer')).toHaveText(COPY.e2)
    expect(stub.posts).toEqual([])
    await shot(page, `e2_out_of_mvp_${term.toLowerCase()}.png`)
  }
})

test('e3_side_missing', async ({ page }) => {
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP' } })
  await expect(page.getByTestId('xray-side')).toBeVisible()
  await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(page.getByTestId('xray-e3')).toHaveText(COPY.e3)
  await expect(page.getByTestId('xray-confirm')).toBeDisabled()
  await shot(page, 'e3_side_missing.png')
})

test('e4_side_conflict', async ({ page }) => {
  // the two tags disagree: both values shown as from the file, neither selected
  const stub = await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L', Laterality: 'R' }, notices: ['side_conflict', 'orientation_missing'] })
  const side = page.getByTestId('xray-side')
  await expect(side.getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(side.locator('label', { hasText: 'Left' }).locator('.xc-tag')).toHaveText('from the file')
  await expect(side.locator('label', { hasText: 'Right' }).locator('.xc-tag')).toHaveText('from the file')
  await expect(page.getByTestId('xray-confirm')).toBeDisabled()
  await side.getByRole('radio', { name: /^Right/ }).check()
  await expect(page.getByTestId('xray-e4')).toHaveText('The file says Left, but you chose Right. Which is correct?')
  await shot(page, 'e4_side_conflict.png')
  await page.getByTestId('xray-confirm').click()
  await expect(page.getByTestId('xray-viewer')).toBeVisible()
  // the server logs the choice with a timestamp (intake.json); the viewer sends exactly what the user picked
  expect(stub.posts).toEqual([{ region: 'knee', view: 'AP', side: 'R', flipped: false }])
  expect(stub.history[0]).toMatchObject({ side: 'R', by: 'user' })
  expect(String(stub.history[0].at)).toMatch(/^\d{4}-\d\d-\d\dT/)

  // the user overriding a single tag
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await openXray(page, { md: { BodyPartExamined: 'KNEE', ViewPosition: 'AP', ImageLaterality: 'L' } })
  await expect(page.getByTestId('xray-e4')).toHaveCount(0)
  await page.getByTestId('xray-side').getByRole('radio', { name: /^Right/ }).check()
  await expect(page.getByTestId('xray-e4')).toHaveText('The file says Left, but you chose Right. Which is correct?')
  await shot(page, 'e4_side_override.png')
})

test('e5_volume_in_xray', async ({ page }) => {
  await refusedJob(page, COPY.e5)
  await shot(page, 'e5_volume_in_xray.png')
})

test('e6_multiframe', async ({ page }) => {
  await openXray(page, { md: { BodyPartExamined: 'CHEST', ViewPosition: 'PA' }, notices: ['multiframe', 'orientation_missing'] })
  await expect(page.getByTestId('scan-warnings')).toHaveText(COPY.e6)
  await shot(page, 'e6_multiframe.png')
  await confirmForm(page, {})
  await expect(page.getByTestId('xray-notices')).toContainText(COPY.e6)
})

test('e7_for_processing', async ({ page }) => {
  await openXray(page, { md: { BodyPartExamined: 'CHEST', ViewPosition: 'PA' }, notices: ['for_processing'] })
  await expect(page.getByTestId('scan-warnings')).toHaveText(COPY.e7)
  await shot(page, 'e7_for_processing.png')
  await confirmForm(page, {})
  await expect(page.getByTestId('xray-notices')).toContainText(COPY.e7)
})

test('e8_undecodable', async ({ page }) => {
  await refusedJob(page, COPY.e8)
  await shot(page, 'e8_undecodable.png')
})

test('e9_phone_photo', async ({ page }) => {
  await openXray(page, { md: {}, is_photo: true, modality: 'XR', notices: ['phone_photo'], spacing: null })
  await expect(page.getByTestId('scan-warnings')).toHaveText(COPY.e9)
  await expect(page.getByTestId('xray-region')).toHaveValue('')
  await expect(page.locator('.xc-tag')).toHaveCount(0)
  await page.getByTestId('xray-region').selectOption('ankle')
  await expect(page.getByTestId('xray-side').getByRole('radio', { checked: true })).toHaveCount(0) // side always asked
  // the display image the viewer gets is the server's PNG: no EXIF / GPS chunk in it
  const png = await page.evaluate(async () => new Uint8Array(await (await fetch('/r/xray.png')).arrayBuffer()).join(','))
  const bytes = Buffer.from(png.split(',').map(Number))
  expect(bytes.equals(PNG)).toBe(true)
  expect(bytes.includes(Buffer.from('eXIf'))).toBe(false)
  await shot(page, 'e9_phone_photo.png')
})

test('e10_burned_in', async ({ page }) => {
  for (const [name, md] of [['yes', { BodyPartExamined: 'HAND', ViewPosition: 'PA', ImageLaterality: 'R', BurnedInAnnotation: 'YES' }], ['missing', { BodyPartExamined: 'HAND', ViewPosition: 'PA', ImageLaterality: 'R' }]] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await openXray(page, { md, notices: ['burned_in'] })
    await expect(page.getByTestId('scan-warnings')).toHaveText(COPY.e10) // before display
    await lockedBeforeConfirm(page)
    await shot(page, `e10_burned_in_${name}.png`)
  }
})

test('e11_multi_upload', async ({ page }) => {
  // several photos chosen at once: refused in the browser, no job is created
  const jobs = await chooseFiles(page, [1, 2, 3].map((n) => ({ name: `xray${n}.png`, mimeType: 'image/png', buffer: PNG })))
  await expect(page.getByRole('alert')).toContainText(COPY.e11)
  expect(jobs).toEqual([])
  await shot(page, 'e11_multi_upload_client.png')
  // a ZIP with three X-rays: the server refuses the whole upload with the same copy
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await refusedJob(page, COPY.e11)
  await shot(page, 'e11_multi_upload.png')
})

test('p4_heic_upload', async ({ page }) => {
  const jobs = await chooseFiles(page, [{ name: 'IMG_0042.HEIC', mimeType: 'image/heic', buffer: Buffer.from('....ftypheic') }])
  await expect(page.getByRole('alert')).toContainText(COPY.heic)
  expect(jobs).toEqual([])
  await shot(page, 'p4_heic.png')
})
