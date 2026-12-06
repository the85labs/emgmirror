import { expect, test, type Page } from '@playwright/test'
import { acceptNotice } from './helpers'

// ANN-25: a DICOM ZIP (or a ZIP of volumes) with more than one usable candidate shows the series picker with the
// recommended one selected; the user confirms or changes it before processing starts. The job API is stubbed;
// no scan data is involved (the uploaded ZIP is an empty archive).

const JOB = 'abcdef0123456789abcdef02'
const EMPTY_ZIP = Buffer.from('PK\u0005\u0006' + '\0'.repeat(18), 'latin1')

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

const DICOM_LISTING = {
  job: JOB,
  version: 1,
  kind: 'dicom',
  selectable: true,
  default: '2',
  default_reason: 'series 2 has the finest voxel volume',
  error: null,
  selected: null,
  candidates: [
    { id: '2', series_number: 2, description: 'Bone 0.5', kernel: 'FC30', modality: 'CT', rows: 512, cols: 512, slices: 1500, loaded_slices: 1500, slice_thickness_mm: 0.5, slice_spacing_mm: 0.5, usable: true, default: true, problems: [] },
    { id: '3', series_number: 3, description: 'Soft 2.0', kernel: 'FC03', modality: 'CT', rows: 512, cols: 512, slices: 375, loaded_slices: 375, slice_thickness_mm: 2, slice_spacing_mm: 2, usable: true, default: false, problems: [] },
    { id: '4', series_number: 4, description: 'Scout', kernel: 'FC03', modality: 'CT', rows: 512, cols: 512, slices: 3, loaded_slices: 3, slice_thickness_mm: 5, slice_spacing_mm: 5, usable: false, default: false, problems: ['no stack with >= 8 slices (longest 3)'] },
  ],
}

interface Calls {
  starts: string[]
  deletes: number
}

async function stubJobs(page: Page, listing: object): Promise<Calls> {
  const calls: Calls = { starts: [], deletes: 0 }
  await page.route('**/api/jobs?**', (r) => r.fulfill({ json: { job: JOB } }))
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => r.fulfill({ json: { received: 1, size: EMPTY_ZIP.length } }))
  await page.route(`**/api/jobs/${JOB}/series`, (r) => r.fulfill({ json: listing }))
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => {
    calls.starts.push(new URL(r.request().url()).search)
    return r.fulfill({ json: { job: JOB, position: 0 } })
  })
  await page.route(`**/api/jobs/${JOB}`, (r) => {
    if (r.request().method() === 'DELETE') {
      calls.deletes++
      return r.fulfill({ json: { deleted: JOB } })
    }
    return r.fulfill({ json: { state: 'running', step: 'reading' } })
  })
  return calls
}

async function uploadZip(page: Page) {
  await page.goto('./')
  await acceptNotice(page)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name: 'study.zip', mimeType: 'application/zip', buffer: EMPTY_ZIP })
}

test('multi-series DICOM: the recommended series is pre-selected and the user can change it', async ({ page }) => {
  const calls = await stubJobs(page, DICOM_LISTING)
  await uploadZip(page)
  const picker = page.getByTestId('series-picker')
  await expect(picker).toBeVisible()
  await expect(picker).toContainText('This upload has 2 series that can be processed')
  const radios = picker.getByRole('radio')
  await expect(radios).toHaveCount(2)
  const bone = picker.getByRole('radio', { name: /Series 2 · Bone 0\.5/ })
  const soft = picker.getByRole('radio', { name: /Series 3 · Soft 2\.0/ })
  await expect(bone).toBeChecked()
  await expect(picker.getByText('Recommended', { exact: true })).toHaveCount(1)
  await expect(picker.locator('.series-option.on')).toContainText('CT · 1500 slices · 0.5 mm · 512×512 · kernel FC30')
  await expect(picker.getByText('1 other series cannot be processed')).toBeVisible()
  expect(calls.starts).toEqual([]) // nothing starts before the user confirms

  await soft.check()
  await expect(soft).toBeChecked()
  await page.getByRole('button', { name: 'Process this one' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(calls.starts).toHaveLength(1)
  expect(new URLSearchParams(calls.starts[0]).get('series')).toBe('3')
})

test('confirming the recommended series starts with the automatic choice; cancel deletes the job', async ({ page }) => {
  const calls = await stubJobs(page, DICOM_LISTING)
  await uploadZip(page)
  await expect(page.getByTestId('series-picker')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByTestId('series-picker')).toHaveCount(0)
  await expect(page.getByText('Drop the scan here')).toBeVisible()
  await expect.poll(() => calls.deletes).toBe(1)
  expect(calls.starts).toEqual([])

  await uploadZip(page)
  await page.getByRole('button', { name: 'Process this one' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(calls.starts).toHaveLength(1)
  expect(new URLSearchParams(calls.starts[0]).get('series')).toBeNull()
})

test('a single usable series starts straight away, as before', async ({ page }) => {
  const single = { ...DICOM_LISTING, selectable: false, candidates: DICOM_LISTING.candidates.filter((c) => c.id !== '3') }
  const calls = await stubJobs(page, single)
  await uploadZip(page)
  await expect(page.getByText('Working on your scan')).toBeVisible()
  await expect(page.getByTestId('series-picker')).toHaveCount(0)
  expect(calls.starts).toHaveLength(1)
  expect(new URLSearchParams(calls.starts[0]).get('series')).toBeNull()
})

test('a ZIP with a CT and mask volumes offers the volumes', async ({ page }) => {
  const listing = {
    job: JOB,
    version: 1,
    kind: 'volumes',
    selectable: true,
    default: 'case/ct.nii.gz',
    error: null,
    candidates: [
      { id: 'case/ct.nii.gz', name: 'case/ct.nii.gz', dimensions_xyz: [512, 512, 900], spacing_mm_xyz: [0.7, 0.7, 0.6], usable: true, default: true, looks_like_mask: false, problems: [] },
      { id: 'case/liver_mask.nii.gz', name: 'case/liver_mask.nii.gz', dimensions_xyz: [512, 512, 900], spacing_mm_xyz: [0.7, 0.7, 0.6], usable: true, default: false, looks_like_mask: true, problems: [] },
    ],
  }
  const calls = await stubJobs(page, listing)
  await uploadZip(page)
  const picker = page.getByTestId('series-picker')
  await expect(picker).toContainText('This upload has 2 volumes that can be processed')
  await expect(picker.getByRole('radio', { name: /case\/ct\.nii\.gz/ })).toBeChecked()
  await expect(picker.getByText('looks like a mask or label file')).toBeVisible()
  await picker.getByRole('radio', { name: /liver_mask/ }).check()
  await page.getByRole('button', { name: 'Process this one' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(new URLSearchParams(calls.starts[0]).get('series')).toBe('case/liver_mask.nii.gz')
})

test('an unreadable study reports the listing error instead of starting', async ({ page }) => {
  const calls = await stubJobs(page, {})
  await page.unroute(`**/api/jobs/${JOB}/series`)
  await page.route(`**/api/jobs/${JOB}/series`, (r) =>
    r.fulfill({ status: 422, json: { detail: 'The ZIP file is damaged or incomplete; create it again and upload it again.' } }),
  )
  await uploadZip(page)
  await expect(page.getByRole('alert')).toContainText('damaged or incomplete')
  expect(calls.starts).toEqual([])
})
