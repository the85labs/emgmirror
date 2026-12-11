// ANN-86 DW-5: second-opinion sharing UI (owner dialog, read-only grantee view, "Shared with me").
// The server is stubbed here; its access rules are tested in tests/test_ctapp_sharing.py.
import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { BOX_A, JOB_A, serveCases, syntheticCase } from './care_helpers'

const SHOTS = !!process.env.SCREENSHOTS
const OUT = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'ct_platform', 'results', 'img', 'ANN-86')
test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

const VIEW = `./?result=${encodeURIComponent(`/results/${JOB_A}/`)}&job=${JOB_A}`
const GRANTEE = '0123456789abcdef0123456789abcdef'

async function openAs(page: Page, access: 'owner' | 'shared', sharing: boolean) {
  await serveCases(page, [syntheticCase(JOB_A, BOX_A, { access })], { sharing })
  const grants: { grantee: string; granted_at: number }[] = []
  const calls: string[] = []
  await page.route(`**/api/jobs/${JOB_A}/shares**`, async (r) => {
    const req = r.request()
    calls.push(`${req.method()} ${new URL(req.url()).search}`)
    if (req.method() === 'POST') {
      const body = req.postDataJSON() as { email: string }
      if (!body.email.includes('@')) return r.fulfill({ status: 400, json: { detail: 'Enter the e-mail address the person signs in with.' } })
      grants.push({ grantee: GRANTEE, granted_at: 1765400000 })
      return r.fulfill({ json: { job: JOB_A, share: grants[0], created: true } })
    }
    if (req.method() === 'DELETE') {
      grants.splice(0)
      return r.fulfill({ json: { job: JOB_A, revoked: GRANTEE } })
    }
    return r.fulfill({ json: { job: JOB_A, shares: grants } })
  })
  await page.goto(VIEW)
  await page.waitForFunction(() => (window as unknown as { __ctv?: unknown }).__ctv, null, { timeout: 60_000 })
  return calls
}

test('owner: share for second opinion, then stop sharing', async ({ page }) => {
  const calls = await openAs(page, 'owner', true)
  await page.getByTestId('share-open').click()
  const dlg = page.getByTestId('share-dialog')
  await expect(dlg).toBeVisible()
  await expect(dlg).toContainText('view-only access')
  await expect(dlg.getByTestId('share-none')).toBeVisible()
  await dlg.getByLabel('Colleague’s sign-in e-mail').fill('colleague@example.org')
  await dlg.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(dlg.getByRole('status')).toHaveText('Shared. Your colleague will see it under “Shared with me”.')
  await expect(dlg.getByTestId('share-list')).toContainText('colleague@example.org')
  if (SHOTS) {
    fs.mkdirSync(OUT, { recursive: true })
    await page.screenshot({ path: path.join(OUT, 'share_dialog_owner.png') })
  }
  await dlg.getByRole('button', { name: 'Stop sharing' }).click()
  await expect(dlg.getByTestId('share-none')).toBeVisible()
  expect(calls).toContain(`DELETE ?grantee=${GRANTEE}`)
  // the e-mail address is remembered in this browser only, and dropped on revoke
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('ctv-share-email:')))).toEqual([])
})

test('flag off: no share button', async ({ page }) => {
  await openAs(page, 'owner', false)
  await expect(page.getByTestId('delete-upload')).toBeVisible()
  await expect(page.getByTestId('share-open')).toHaveCount(0)
})

test('grantee: read-only view with a banner, no delete, review, share or edits', async ({ page }) => {
  await openAs(page, 'shared', true)
  await expect(page.getByTestId('shared-banner')).toHaveText('Shared with you to view only. You cannot change, share or delete this case.')
  await expect(page.getByTestId('delete-upload')).toHaveCount(0)
  await expect(page.getByTestId('share-open')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Review', exact: true })).toHaveCount(0)
  await expect(page.getByTestId('model-canvas').locator('canvas')).toBeVisible()
  if (SHOTS) {
    await page.waitForTimeout(600)
    await page.screenshot({ path: path.join(OUT, 'shared_view_grantee.png') })
  }
})

test('upload page lists cases shared with me (until the DW-1 case library takes over)', async ({ page }) => {
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: null, sharing: true } }))
  await page.route('**/api/shared', (r) => r.fulfill({ json: { cases: [{ job: JOB_A, kind: 'CT', state: 'done', created: 1765400000, granted_at: 1765400100, access: 'shared' }] } }))
  await page.goto('./')
  const section = page.getByTestId('shared-with-me')
  await expect(section).toContainText('Shared with me')
  await expect(section).toContainText('CT')
  const open = section.getByRole('link', { name: 'Open' })
  await expect(open).toHaveAttribute('href', `/?result=${encodeURIComponent(`/results/${JOB_A}/`)}&job=${JOB_A}`)
})

test('upload page shows no shared section when sharing is off', async ({ page }) => {
  let asked = false
  await page.route('**/api/config', (r) => r.fulfill({ json: { retention_days: null, sharing: false } }))
  await page.route('**/api/shared', (r) => {
    asked = true
    return r.fulfill({ status: 404, json: {} })
  })
  await page.goto('./')
  await expect(page.getByRole('heading', { name: /Upload a CT scan/ })).toBeVisible()
  await page.waitForTimeout(500)
  await expect(page.getByTestId('shared-with-me')).toHaveCount(0)
  expect(asked).toBe(false)
})
