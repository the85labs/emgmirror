import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

// ANN-73: on a CPU install the server publishes coarse draft bones (result/draft/) before the full-quality model.
// The viewer shows the draft with a persistent label and no measurement tools, then swaps to the final manifest.
// The job API and result folder are stubbed with the public Visible Human demo shipped in public/demo.

const DEMO = path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton')
const JOB = '0123456789abcdef01234567'
const DRAFT_LABEL = 'Draft bones (3 mm, coarse): full-quality model still processing.'
const PREVIEW_READY = { ready: true, file: 'preview.json', url: `/results/${JOB}/`, seconds: 4 }
const DRAFT_READY = { ready: true, file: 'draft/manifest.json', url: `/results/${JOB}/draft/`, seconds: 150 }
const running = { state: 'running', step: 'segmenting', preview: PREVIEW_READY, draft: DRAFT_READY }
const preview = { version: 1, stage: 'preview', modality: 'CT', volumes: { ct: 'ct.nii.gz' }, study: { study_date: null, series_description: 'Uploaded CT', study_hash: JOB.slice(0, 12) } }
const demo = JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8'))
const manifest = { ...demo, stage: 'complete', volumes: { ct: 'ct.nii.gz', labels: 'labels.nii.gz' } }
const draft = { ...demo, stage: 'draft', modality: 'CT', draft: { resolution_mm: 3, source: 'totalsegmentator:total-fast' } }

test.use({ serviceWorkers: 'block' })

async function stub(page: Page, status: Record<string, unknown>) {
  const state = { status, glb: [] as string[] }
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: state.status }))
  const files: Record<string, string> = { 'ct.nii.gz': 'ct_preview.nii.gz', 'labels.nii.gz': 'labels_preview.nii.gz', 'combined_web.glb': 'combined_web.glb' }
  await page.route((url) => url.pathname.startsWith('/r/'), (r) => {
    const p = new URL(r.request().url()).pathname
    const s = state.status as { state: string; draft?: { ready: boolean } }
    if (p === '/r/preview.json') return r.fulfill({ json: preview })
    if (p === '/r/manifest.json') return s.state === 'done' ? r.fulfill({ json: manifest }) : r.fulfill({ status: 404, body: '' })
    if (p === '/r/draft/manifest.json') return s.draft?.ready ? r.fulfill({ json: draft }) : r.fulfill({ status: 404, body: '' })
    if (p.endsWith('.glb')) state.glb.push(p)
    const name = p.replace(/^\/r\/(draft\/)?/, '')
    if (files[name]) return r.fulfill({ path: path.join(DEMO, files[name]) })
    return r.fulfill({ status: 404, body: '' })
  })
  await page.goto(`./?result=/r/&job=${JOB}`)
  return state
}

test('draft bones show with a persistent label and no measurement tools, then the final model replaces them', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const state = await stub(page, running)
  await page.getByRole('tab', { name: '3D model' }).click()

  const label = page.getByTestId('draft-label')
  await expect(label).toHaveText(DRAFT_LABEL)
  await page.waitForFunction(() => (window as unknown as { __ctvDraft?: unknown }).__ctvDraft, null, { timeout: 60_000 })
  expect(state.glb).toEqual(['/r/draft/combined_web.glb'])
  await expect(page.getByTestId('model-pending')).toHaveCount(0)
  // the draft is for looking only: no measuring, cutting or downloads
  await expect(page.getByRole('button', { name: 'Measure' })).toHaveCount(0)
  await expect(page.getByRole('group', { name: 'Cut' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Downloads' })).toBeDisabled()
  await expect(page.getByRole('button', { name: /View from anterior/i }).first()).toBeVisible()
  // the label persists: still there after using the model view and switching tabs
  await page.getByRole('tab', { name: 'CT slices' }).click()
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(label).toHaveText(DRAFT_LABEL)
  expect(await page.evaluate(() => (window as unknown as { __ctv?: unknown }).__ctv)).toBeUndefined()

  state.status = { ...running, state: 'done', step: 'done' }
  await expect(label).toHaveCount(0, { timeout: 30_000 })
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  // (the light copy is missing from this stub: the viewer goes on to the full model)
  expect([...new Set(state.glb)]).toEqual(['/r/draft/combined_web.glb', '/r/combined_first.glb', '/r/combined_web.glb'])
  await expect(page.getByRole('button', { name: 'Measure' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Downloads' })).toBeEnabled()
  await expect(page.getByText(/143 of 143 shown/)).toBeVisible()
  expect(errors).toEqual([])
})

test('without a draft the model tab waits as before', async ({ page }) => {
  await stub(page, { ...running, draft: { ready: false, error_class: 'internal' } })
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('model-pending')).toContainText('3D bone model processing…')
  await expect(page.getByTestId('draft-label')).toHaveCount(0)
})

test('a failed full-quality pass is reported, not hidden behind the draft', async ({ page }) => {
  const state = await stub(page, running)
  await page.getByRole('tab', { name: '3D model' }).click()
  await expect(page.getByTestId('draft-label')).toHaveText(DRAFT_LABEL)
  state.status = { ...running, state: 'failed', error: `Something went wrong on our side (reference ${JOB}).`, error_class: 'internal', action: 'Retry later.', retryable: true }
  await expect(page.getByTestId('model-pending')).toContainText('The 3D model could not be built.', { timeout: 30_000 })
  await expect(page.getByTestId('draft-label')).toHaveCount(0)
  await expect(page.getByText(/of 143 shown/)).toHaveCount(0) // the draft's structures leave with it
})
