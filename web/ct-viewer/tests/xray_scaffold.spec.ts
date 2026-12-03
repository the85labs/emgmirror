import { expect, test } from '@playwright/test'
import { openXrayFixture } from './xrayHelpers'
import { shot } from './e2e/server'

// ANN-67 scaffold smoke: the v2 `xray_reference` manifest loads, the 3D view is locked until confirmed (A5
// groundwork), and the labels mount after confirmation. Owners replace these checks with their AC tests.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

test('scaffold: an unconfirmed X-ray shows the confirm form and no skeleton', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await openXrayFixture(page, 'knee_ap_unconfirmed')
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'true')
  await expect(page.getByTestId('xray-confirm-form')).toBeVisible()
  await expect(page.getByTestId('xray-skeleton')).toHaveCount(0)
  await shot(page, 'ANN-67_scaffold_locked')
  expect(errors).toEqual([])
})

test('scaffold: a confirmed X-ray mounts the skeleton slot and the labels', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  await expect(page.getByTestId('xray-reference')).toHaveAttribute('data-locked', 'false')
  await expect(page.getByTestId('xray-skeleton')).toHaveCount(1)
  await expect(page.getByTestId('xray-badge')).toHaveText('Reference anatomy, not your bones.')
  await expect(page.getByTestId('xray-adult-note')).toHaveText("The reference skeleton is an adult. Children's bones look different on X-rays.")
})
