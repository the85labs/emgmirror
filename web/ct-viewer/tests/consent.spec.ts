import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page, type Request } from '@playwright/test'
import path from 'node:path'
import { NOTICE_VERSION } from '../src/upload/noticeCopy'
import { acceptNotice } from './helpers'

// ANN-77: notice and consent before any upload (18+ only). The job API is stubbed; no patient data is used.

const JOB = 'abcdef0123456789abcdef01'
const BLOCK = 'Right now we can only accept X-rays of adults. Nothing has been uploaded.'
const AGE = 'I am 18 or older, and this X-ray is of someone 18 or older.'
const SHOTS = path.join(import.meta.dirname, '..', 'test-results')
// a seeded DICOM-style PatientName: must never reach the event log or the server
const PATIENT = 'ZZDOE^QQJANE'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64',
)

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } })

/** Every request to the upload endpoints (create, part, start, series). */
function watchUploads(page: Page): Request[] {
  const seen: Request[] = []
  page.on('request', (r) => {
    if (/\/api\/jobs(\?|\/|$)/.test(new URL(r.url()).pathname + new URL(r.url()).search)) seen.push(r)
  })
  return seen
}

async function stubJobs(page: Page): Promise<string[]> {
  const created: string[] = []
  await page.route('**/api/jobs?**', (r) => {
    created.push(new URL(r.request().url()).search)
    return r.fulfill({ json: { job: JOB } })
  })
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => r.fulfill({ json: { received: 1, size: PNG.length } }))
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => r.fulfill({ json: { job: JOB, position: 0 } }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'running', step: 'reading' } }))
  return created
}

const fileInputs = (page: Page) => page.locator('input[type=file]')
const consentBox = (page: Page) => page.getByRole('checkbox', { name: /I have read this notice/ })
const ageBox = (page: Page) => page.getByRole('checkbox', { name: AGE })
const cont = (page: Page) => page.getByRole('button', { name: 'Continue to upload' })

test('N1/N2: the file picker is not in the DOM until both unticked-by-default boxes are ticked', async ({ page }) => {
  const uploads = watchUploads(page)
  await page.goto('./')
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await expect(fileInputs(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Choose/ })).toHaveCount(0)
  await expect(consentBox(page)).not.toBeChecked()
  await expect(ageBox(page)).not.toBeChecked()
  await expect(cont(page)).toBeDisabled()

  await consentBox(page).check()
  await expect(cont(page)).toBeDisabled()
  await expect(fileInputs(page)).toHaveCount(0)
  await consentBox(page).uncheck()
  await ageBox(page).check()
  await expect(cont(page)).toBeDisabled()
  await expect(fileInputs(page)).toHaveCount(0)

  await consentBox(page).check()
  await expect(cont(page)).toBeEnabled()
  await page.screenshot({ path: path.join(SHOTS, 'ANN-77_consent.png'), fullPage: true })
  await cont(page).click()
  await expect(fileInputs(page)).toHaveCount(3) // CT/MRI folder, CT/MRI file and the X-ray entry (Demo 003)
  await expect(page.getByTestId('consent-gate')).toHaveCount(0)
  expect(uploads).toEqual([])
})

test('N2: every upload entry point goes through the same gate', async ({ page }) => {
  // there is one upload flow for doctors and the public: the home page, and the viewer's "Upload a different
  // series" / "Upload another scan" / new-scan links (ANN-82: "/?upload=1"; "/" is My cases when signed in)
  for (const entry of ['./', '/?from=viewer', '/?upload=1']) {
    await page.goto(entry)
    await expect(page.getByTestId('consent-gate')).toBeVisible()
    await expect(fileInputs(page)).toHaveCount(0)
  }
})

test('N3: "No, or I don\'t know" shows the calm block screen and nothing is uploaded', async ({ page }) => {
  const uploads = watchUploads(page)
  await stubJobs(page)
  await page.goto('./')
  await consentBox(page).check() // consent alone is not enough
  await page.getByRole('button', { name: 'No, or I don’t know' }).click()
  const block = page.getByTestId('consent-blocked')
  await expect(block).toBeVisible()
  await expect(block.getByText(BLOCK, { exact: true })).toBeVisible()
  await expect(block.getByRole('heading')).toBeFocused()
  await expect(fileInputs(page)).toHaveCount(0)
  await page.screenshot({ path: path.join(SHOTS, 'ANN-77_blocked.png'), fullPage: true })
  const axe = await new AxeBuilder({ page }).analyze()
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])

  // back to the notice: the 18+ box is cleared again
  await page.getByRole('button', { name: 'Back to the notice' }).click()
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  await expect(ageBox(page)).not.toBeChecked()
  await expect(cont(page)).toBeDisabled()
  await page.waitForTimeout(300)
  expect(uploads.map((r) => r.url())).toEqual([])
})

test('N4/N8: the job is created with consent_at and notice_version; events carry no file name or header value', async ({ page }) => {
  const created = await stubJobs(page)
  await page.goto('./')
  const before = Date.now()
  await acceptNotice(page)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: `${PATIENT}_knee.png`, mimeType: 'image/png', buffer: PNG })
  // ANN-78: a PNG must be checked for printed details before it can be sent (redact.spec.ts covers drawing boxes)
  await page.getByRole('button', { name: 'Nothing to hide' }).click()
  await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()

  expect(created).toHaveLength(1)
  const q = new URLSearchParams(created[0])
  expect(q.get('notice_version')).toBe(NOTICE_VERSION)
  const at = Date.parse(q.get('consent_at')!)
  expect(q.get('consent_at')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  expect(at).toBeGreaterThanOrEqual(before - 1000)
  expect(at).toBeLessThanOrEqual(Date.now())
  expect(created[0]).not.toContain('ZZDOE')

  const events = await page.evaluate(() => (window as unknown as { __ctvEvents?: object[] }).__ctvEvents ?? [])
  expect(events.map((e) => (e as { name: string }).name)).toEqual(expect.arrayContaining(['notice_shown', 'consent_given', 'upload_started']))
  for (const e of events) expect(Object.keys(e).every((k) => ['name', 'ts', 'job_id', 'region', 'view', 'side'].includes(k))).toBe(true)
  expect(events).toContainEqual(expect.objectContaining({ name: 'upload_started', job_id: JOB }))
  const log = JSON.stringify(events)
  for (const needle of ['ZZDOE', 'QQJANE', 'knee', '.png']) expect(log).not.toContain(needle)
})

test('N5: the retention period and contact come from server config; none is shown when retention is null', async ({ page }) => {
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: 3, grievance_contact: 'privacy@example.org' } }))
  await page.goto('./')
  await expect(page.getByTestId('notice-retention')).toHaveText(/older than 3 days\./)
  const notice = page.getByTestId('notice-text')
  await expect(notice).toContainText('privacy@example.org')
  await expect(notice).not.toContainText('{{')

  await page.unroute('**/api/config')
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: 1.25, grievance_contact: null } }))
  await page.reload()
  await expect(page.getByTestId('notice-retention')).toHaveText(/older than 30 hours\./)

  await page.unroute('**/api/config')
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: null, grievance_contact: null } }))
  await page.reload()
  await expect(notice).toContainText('contact details to be added before release')
  await expect(page.getByTestId('notice-retention')).toHaveCount(0)
  const text = (await page.getByTestId('consent-gate').innerText()).toLowerCase()
  for (const banned of ['24 h', 'within', 'automatically deleted', 'you can delete your upload', 'train any ai']) expect(text).not.toContain(banned)
  expect(text).not.toMatch(/\d+\s*(h|hours?|days?)\b/)
})

test('N7: keyboard only, and axe finds no violations on the notice', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByTestId('consent-gate')).toBeVisible()
  const axe = await new AxeBuilder({ page }).analyze()
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])

  await consentBox(page).focus()
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab')
  await expect(ageBox(page)).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab')
  await expect(cont(page)).toBeFocused()
  const ready = await new AxeBuilder({ page }).analyze() // with Continue enabled
  expect(ready.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Choose scan folder' })).toBeVisible()
  const after = await new AxeBuilder({ page }).analyze()
  expect(after.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])
})
