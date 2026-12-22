import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

// ANN-29: a failed job shows the server's plain message with Retry and Upload a different series, never a
// blank page or a previous result; a partial run shows what was not modelled. The job API is stubbed.

const DEMO = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton')
const JOB = '0123456789abcdef01234567'
const PREVIEW_READY = { ready: true, file: 'preview.json', url: `/results/${JOB}/`, seconds: 4 }
const preview = { version: 1, stage: 'preview', modality: 'CT', volumes: { ct: 'ct.nii.gz' }, study: { study_date: null, series_description: 'Uploaded CT', study_hash: JOB.slice(0, 12) } }
const manifest = { ...JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8')), stage: 'complete', volumes: { ct: 'ct.nii.gz', labels: 'labels.nii.gz' } }
const internal = { error: `Something went wrong on our side (reference ${JOB}).`, error_class: 'internal', action: 'Retry later.', retryable: true }

test.use({ serviceWorkers: 'block' })

async function stub(page: Page, status: Record<string, unknown>, result: Record<string, unknown> = manifest) {
  const state = { status, retries: 0 }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: state.status }))
  await page.route(`**/api/jobs/${JOB}/retry`, (r) => {
    if (r.request().method() !== 'POST') return r.fulfill({ status: 405, body: '' })
    state.retries += 1
    state.status = { state: 'queued', step: 'received' }
    return r.fulfill({ json: { job: JOB, state: 'queued', position: 1 } })
  })
  const files: Record<string, string> = { 'ct.nii.gz': 'ct_preview.nii.gz', 'labels.nii.gz': 'labels_preview.nii.gz', 'combined_web.glb': 'combined_web.glb' }
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const name = new URL(r.request().url()).pathname.split('/').pop()!
    const s = state.status as { state: string; preview?: unknown }
    if (name === 'preview.json') return s.preview ? r.fulfill({ json: preview }) : r.fulfill({ status: 404, body: '' })
    if (name === 'manifest.json') return s.state === 'done' ? r.fulfill({ json: result }) : r.fulfill({ status: 404, body: '' })
    if (files[name]) return r.fulfill({ path: path.join(DEMO, files[name]) })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  return state
}

test('a job that failed before the preview shows the reason, Retry and Upload a different series', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const state = await stub(page, { state: 'failed', step: 'reading', ...internal, error_class: 'out_of_memory', error: 'The scan is too large for the current processing worker.', action: 'Retry later, or upload a smaller series.' })
  const panel = page.getByTestId('job-state')
  await expect(panel).toContainText('The scan is too large for the current processing worker.')
  await expect(panel).toContainText('Suggested: Retry later, or upload a smaller series.')
  await expect(page.getByRole('alert')).toHaveCount(0) // no generic "could not read the result" error
  await expect(panel.getByRole('link', { name: 'Upload a different series' })).toHaveAttribute('href', '/?upload=1')

  await panel.getByRole('button', { name: 'Retry' }).click()
  // the page restarts on the re-queued job and waits for the scan to be read
  await expect(page.getByTestId('job-state')).toContainText('Working on your scan', { timeout: 30_000 })
  expect(state.retries).toBe(1)
  await expect(page.getByTestId('job-failed')).toHaveCount(0)

  // the new attempt publishes its preview: the volume opens without a reload
  state.status = { state: 'running', step: 'segmenting', preview: PREVIEW_READY }
  await expect(page.getByTestId('job-state')).toHaveCount(0, { timeout: 30_000 })
  await expect(page.getByRole('tab', { name: '3D volume' })).toHaveAttribute('aria-selected', 'true')
  expect(errors).toEqual([])
})

test('a refused scan offers only a different series', async ({ page }) => {
  await stub(page, { state: 'failed', step: 'reading', error: 'X-ray support is coming soon; please upload a CT or MRI.', error_class: 'input_refused', action: 'Upload a different series.', retryable: false })
  const panel = page.getByTestId('job-state')
  await expect(panel).toContainText('This scan could not be used')
  await expect(panel).toContainText('X-ray support is coming soon')
  await expect(panel.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await panel.getByRole('link', { name: 'Upload a different series' }).click()
  await expect(page.getByRole('heading', { name: 'Upload a CT scan. Get a 3D model.' })).toBeVisible()
})

test('a failed model build keeps the preview and offers Retry', async ({ page }) => {
  const state = await stub(page, { state: 'failed', step: 'segmenting', preview: PREVIEW_READY, ...internal })
  await page.getByRole('tab', { name: '3D model' }).click()
  const pending = page.getByTestId('model-pending')
  await expect(pending).toContainText('The 3D model could not be built.')
  await expect(pending).toContainText(`reference ${JOB}`)
  await expect(pending.getByRole('link', { name: 'Upload a different series' })).toBeVisible()
  await pending.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByTestId('job-state')).toContainText('Working on your scan', { timeout: 30_000 })
  expect(state.retries).toBe(1)
})

test('a failed retry request is reported and the buttons stay', async ({ page }) => {
  await stub(page, { state: 'failed', step: 'reading', ...internal })
  await page.route(`**/api/jobs/${JOB}/retry`, (r) => r.fulfill({ status: 409, json: { detail: 'This job has been retried too often. Upload the scan again.' } }))
  const panel = page.getByTestId('job-state')
  await panel.getByRole('button', { name: 'Retry' }).click()
  await expect(panel.getByRole('alert')).toContainText('retried too often')
  await expect(panel.getByRole('link', { name: 'Upload a different series' })).toBeVisible()
})

test('a partial run names the bones that were not modelled', async ({ page }) => {
  const partial = {
    ...manifest,
    processing: {
      ...(manifest.processing ?? {}),
      profile: 'skeletal',
      partial: true,
      partial_reasons: [
        { code: 'model_unavailable', source: 'moose:clin_ct_peripheral_bones', structures: ['Left humerus', 'Right humerus'], message: 'Model moose:clin_ct_peripheral_bones was unavailable; its structures were not modelled.' },
      ],
    },
  }
  await stub(page, { state: 'done', step: 'done', preview: PREVIEW_READY }, partial)
  const notice = page.getByTestId('partial-notice')
  await expect(notice).toContainText('Some bones were not modelled: Left humerus, Right humerus.')
})

test('a clean result with finding analysis not scheduled shows no partial notice', async ({ page }) => {
  const clean = { ...manifest, analysis: { file: 'analysis.json' }, processing: { ...(manifest.processing ?? {}), profile: 'skeletal', partial: false, partial_reasons: [] } }
  await stub(page, { state: 'done', step: 'done', preview: PREVIEW_READY }, clean)
  await expect(page.getByText(/143 of 143 shown/)).toBeVisible()
  await expect(page.getByTestId('partial-notice')).toHaveCount(0)
})
