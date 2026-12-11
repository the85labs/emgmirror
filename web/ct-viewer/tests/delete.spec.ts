import { expect, test, type Page } from '@playwright/test'

// ANN-30: "Delete upload" on the result page. A confirmation dialog names the upload and says it cannot be undone;
// afterwards the viewer shows the deletion time, stops showing the upload and clears its cached copies. The job API
// and result folder are stubbed (no patient data); the real server's delete is covered by tests/test_ctapp_delete.py
// and, end to end, by e2e_upload.spec.ts.

const JOB = 'abcdef0123456789abcdef30'
const DELETED_AT = '2026-12-06T10:15:00.000+00:00'
// 1x1 grey PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==', 'base64')

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

async function stubJob(page: Page, status: Record<string, unknown>, deletes: string[]) {
  await page.route(`**/api/jobs/${JOB}`, (r) => {
    if (r.request().method() === 'DELETE') {
      deletes.push(r.request().url())
      return r.fulfill({ json: { deleted: JOB, deleted_at: DELETED_AT } })
    }
    return deletes.length ? r.fulfill({ status: 404, json: { detail: 'not found' } }) : r.fulfill({ json: status })
  })
}

async function seedCaches(page: Page) {
  await page.evaluate(async (job) => {
    const c = await caches.open('ctv-offline-v1')
    await c.put(`/results/${job}/xray.png`, new Response('cached image'))
    await c.put(`/results/${job}/manifest.json`, new Response('{}'))
    await c.put('/demo/whole-skeleton/manifest.json', new Response('{}'))
    sessionStorage.setItem(`ctv-upload-name:${job}`, 'knee-left.png')
    localStorage.setItem(`ctv-offline:/results/${job}/`, '2026-12-06T09:00:00Z')
  }, JOB)
}

const cachedUrls = (page: Page) =>
  page.evaluate(async () => {
    const out: string[] = []
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) out.push(new URL(r.url).pathname)
    return out.sort()
  })

test('X-ray result: delete asks first, names the upload, then shows the deletion time and clears cached copies', async ({ page }) => {
  const deletes: string[] = []
  await stubJob(page, { state: 'done', step: 'done', kind: 'xray', created: 1765015200 }, deletes)
  await page.route(`**/results/${JOB}/manifest.json`, (r) =>
    deletes.length
      ? r.fulfill({ status: 404, json: {} })
      : r.fulfill({ json: { version: 1, kind: 'xray_2d', modality: 'DX', image: 'xray.png', dimensions: { rows: 1, columns: 1 }, warnings: [] } }),
  )
  await page.route(`**/results/${JOB}/xray.png`, (r) => r.fulfill({ body: PNG, contentType: 'image/png' }))
  await page.goto(`./?result=${encodeURIComponent(`/results/${JOB}/`)}&job=${JOB}`)
  await expect(page.getByTestId('xray-result')).toBeVisible()
  await seedCaches(page)

  // cancel changes nothing
  await page.getByTestId('delete-upload').click()
  const dialog = page.getByTestId('delete-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('delete-name')).toHaveText('“knee-left.png” (X-ray)')
  await expect(dialog).toContainText('This cannot be undone.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  expect(deletes).toEqual([])
  await expect(page.getByTestId('xray-result')).toBeVisible()

  await page.getByTestId('delete-upload').click()
  await dialog.getByRole('button', { name: 'Delete permanently' }).click()
  const notice = page.getByTestId('deleted-notice')
  await expect(notice).toContainText('Upload deleted')
  await expect(notice.locator('time')).toHaveAttribute('datetime', DELETED_AT)
  await expect(notice).toContainText('Deleted on')
  expect(deletes).toHaveLength(1)
  await expect(page.getByTestId('xray-result')).toHaveCount(0)
  await expect(page.locator('img')).toHaveCount(0)
  expect(new URL(page.url()).search).toBe('') // the deleted upload's address is gone from this history entry
  expect(await cachedUrls(page)).toEqual(['/demo/whole-skeleton/manifest.json'])
  const stored = await page.evaluate((job) => [sessionStorage.getItem(`ctv-upload-name:${job}`), localStorage.getItem(`ctv-offline:/results/${job}/`)], JOB)
  expect(stored).toEqual([null, null])
})

test('a job still processing (or failed before a preview) can be deleted from the top bar, named by kind and time', async ({ page }) => {
  const deletes: string[] = []
  await stubJob(page, { state: 'running', step: 'reading', kind: 'CT', created: 1765015200 }, deletes)
  await page.route(`**/results/${JOB}/**`, (r) => r.fulfill({ status: 404, json: { detail: 'not found' } }))
  await page.goto(`./?result=${encodeURIComponent(`/results/${JOB}/`)}&job=${JOB}`)
  await expect(page.getByTestId('job-state')).toBeVisible()
  await page.getByTestId('delete-upload').click()
  await expect(page.getByTestId('delete-name')).toContainText('Your CT scan uploaded')
  await page.getByTestId('delete-dialog').getByRole('button', { name: 'Delete permanently' }).click()
  await expect(page.getByTestId('deleted-notice')).toBeVisible()
  await expect(page.getByTestId('job-state')).toHaveCount(0)
  expect(deletes).toHaveLength(1)
})

test('the public demo has no delete button', async ({ page }) => {
  await page.goto('./?result=demo/whole-skeleton/')
  await expect(page.getByRole('tab', { name: '3D model' })).toBeVisible()
  await expect(page.getByTestId('delete-upload')).toHaveCount(0)
})

test('the upload page words retention only from the server config (CTAPP_RETENTION_DAYS, shown in the notice)', async ({ page }) => {
  // MVP-3: the ANN-77 notice is the one retention statement; it words ANN-30's retention_days and nothing else
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: null } }))
  await page.goto('./')
  const gate = page.getByTestId('consent-gate')
  await expect(gate).toBeVisible()
  await expect(page.getByTestId('notice-retention')).toHaveCount(0)
  await expect(gate).not.toContainText('24 hours')
  await page.unroute('**/api/config')
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: 30 } }))
  await page.reload()
  await expect(page.getByTestId('notice-retention')).toHaveText(/older than 30 days\./)
})
