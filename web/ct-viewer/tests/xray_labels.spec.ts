import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { ABOUT_COPY, XRAY_COPY } from '../src/xray/copy'
import { openXrayFixture } from './xrayHelpers'
import { shot } from './e2e/server'

// ANN-67 X6: labels, About and X-ray notes on the reference view (D1-D4, D6, E6, E7, E9/E10 on the view, F1, F4).
// Test names start with the AC id (design section 8). Synthetic fixtures only.

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

const MODES = [/^on body$/i, /^side by side$/i, /^x-ray only$/i]

/** X5's mode toggle; absent until X5 is integrated (those checks are skipped, not faked). */
async function modeControl(page: Page, name: RegExp) {
  const radio = page.getByRole('radio', { name })
  if (await radio.count()) return radio.first()
  const button = page.getByRole('button', { name })
  return (await button.count()) ? button.first() : null
}

function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const rgbOf = (css: string) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)

test('d1_badge: a solid dark chip at the top-left, contrast >= 4.5:1, no animation, no close, opens About', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  const badge = page.getByTestId('xray-badge')
  await expect(badge).toHaveText(XRAY_COPY.badge)
  const style = await badge.evaluate((el) => {
    const s = getComputedStyle(el)
    return { fg: s.color, bg: s.backgroundColor, animation: s.animationName, transition: s.transitionDuration }
  })
  const [l1, l2] = [luminance(rgbOf(style.fg)), luminance(rgbOf(style.bg))].sort((a, b) => b - a)
  const contrast = (l1 + 0.05) / (l2 + 0.05)
  expect(contrast).toBeGreaterThanOrEqual(4.5)
  expect(luminance(rgbOf(style.bg))).toBeLessThan(0.05) // dark chip
  expect(style.animation).toBe('none')
  expect(style.transition).toBe('0s')
  // top-left of the view
  const box = (await badge.boundingBox())!
  const main = (await page.locator('.xray-reference main').boundingBox())!
  expect(box.x - main.x).toBeLessThan(40)
  expect(box.y - main.y).toBeLessThan(40)
  // no close / dismiss control anywhere in the labels, and the badge never goes away
  const labels = page.getByTestId('xray-labels')
  await expect(labels.getByRole('button')).toHaveCount(1)
  await expect(labels.getByRole('button', { name: /close|dismiss|hide|×/i })).toHaveCount(0)
  // no overlap with the highlighted bones (X5 reports the projected rect; checked whenever it is available)
  const rects = await page.evaluate(() => (window as any).__xrayDebug ?? null)
  if (rects?.highlightScreenRect) {
    const h = rects.highlightScreenRect
    const overlap = box.x < h.x + h.width && h.x < box.x + box.width && box.y < h.y + h.height && h.y < box.y + box.height
    expect(overlap).toBe(false)
  } else {
    test.info().annotations.push({ type: 'pending', description: 'highlight rect comes from X5 (__xrayDebug); overlap checked after integration and in b3_region_matrix' })
  }
  await shot(page, 'd1_badge')
  await badge.click()
  await expect(page.getByTestId('xray-about')).toBeVisible()
  await expect(page.getByRole('dialog', { name: ABOUT_COPY.title })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('xray-about')).toHaveCount(0)
  await expect(badge).toBeFocused() // focus returns to the badge
  await expect(badge).toBeVisible()
})

test('d1_badge: keyboard opens and closes About', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  await page.getByTestId('xray-badge').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: ABOUT_COPY.close })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('xray-about')).toHaveCount(0)
})

test('d2_subline: the exact sub-line is shown', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  await expect(page.getByTestId('xray-subline')).toHaveText(XRAY_COPY.subline)
  await expect(page.getByText(XRAY_COPY.subline, { exact: true })).toBeVisible()
})

test('d3_plane_caption: "Your X-ray (original image)." in On body and Side by side', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  const onBody = await modeControl(page, MODES[0])
  test.skip(!onBody, 'needs the X5 shell (mode toggle + plane placement); runs on the integrated base')
  for (const mode of MODES.slice(0, 2)) {
    await (await modeControl(page, mode))!.click()
    await expect(page.getByText(XRAY_COPY.planeCaption, { exact: true }).first()).toBeVisible()
  }
  await shot(page, 'd3_plane_caption')
})

test('d4_about: attribution with DOIs, "converted and decimated", "female subject, Visible Human", region source', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  await page.getByTestId('xray-badge').click()
  const about = page.getByTestId('xray-about')
  await expect(about).toContainText(ABOUT_COPY.datasetDoi)
  await expect(about).toContainText(ABOUT_COPY.paperDoi)
  await expect(about).toContainText('BoneHub')
  await expect(about).toContainText('National Library of Medicine')
  await expect(about).toContainText('converted and decimated')
  await expect(about).toContainText('female subject, Visible Human')
  await expect(page.getByTestId('xray-about-region-source')).toHaveText('Region chosen by: from the file, confirmed by you')
  await expect(page.getByTestId('xray-about-choice')).toHaveText('Knee, Left, AP view')
  await expect(page.getByRole('link', { name: ABOUT_COPY.datasetDoi })).toHaveAttribute('href', ABOUT_COPY.datasetDoi)
  await shot(page, 'd4_about')
})

test('d4_about: a region chosen by the user says "Region chosen by: you"', async ({ page }) => {
  await openXrayFixture(page, 'x6_d4_user_region')
  await page.getByTestId('xray-badge').click()
  await expect(page.getByTestId('xray-about-region-source')).toHaveText('Region chosen by: you')
  await expect(page.getByTestId('xray-about-choice')).toHaveText('Ankle, Right, AP view')
})

test('d4_about: a side changed from the file is recorded in About (B4 record)', async ({ page }) => {
  await openXrayFixture(page, 'x6_d4_side_override')
  await page.getByTestId('xray-badge').click()
  await expect(page.getByTestId('xray-about-changes')).toContainText('Side: the file says Left, you chose Right.')
})

test('d4_about: "female" appears nowhere outside About', async ({ page }) => {
  for (const fixture of ['knee_ap', 'knee_ap_unconfirmed', 'knee_lat_side_conflict', 'x6_f1_elbow', 'x6_e9_photo', 'x6_d4_user_region']) {
    await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-reference')).toBeVisible()
    await expect(page.getByTestId('xray-about')).toHaveCount(0)
    const text = await page.evaluate(() => document.body.innerText + ' ' + [...document.querySelectorAll('[alt],[aria-label],[title]')].map((e) => `${e.getAttribute('alt')} ${e.getAttribute('aria-label')} ${e.getAttribute('title')}`).join(' '))
    expect(text, fixture).not.toMatch(/female/i)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  }
})

test('d4_about_matches_source_txt: About attribution equals public/demo/whole-skeleton/SOURCE.txt', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'demo', 'whole-skeleton', 'SOURCE.txt'), 'utf8')
  const dois = [...source.matchAll(/https:\/\/doi\.org\/[^\s;,]+/g)].map((m) => m[0])
  expect(dois).toEqual([ABOUT_COPY.datasetDoi, ABOUT_COPY.paperDoi])
  expect(source.split(/\r?\n/)[0].trim()).toBe(ABOUT_COPY.datasetTitle)
  expect(source).toContain('CC BY 4.0')
  expect(ABOUT_COPY.licence).toContain('CC BY 4.0')
  expect(source).toMatch(/BoneHub/)
  expect(source).toMatch(/elbow meshes remain partial/)
  expect(ABOUT_COPY.processing).toMatch(/elbows are incomplete/)
})

test('d6_adult_note: the exact adult note on every X-ray view', async ({ page }) => {
  await openXrayFixture(page, 'knee_ap')
  await expect(page.getByTestId('xray-adult-note')).toHaveText(XRAY_COPY.adultNote)
  const onBody = await modeControl(page, MODES[0])
  if (!onBody) {
    test.info().annotations.push({ type: 'pending', description: 'mode toggle comes from X5; all 3 modes re-checked on the integrated base' })
  } else {
    for (const mode of MODES) {
      await (await modeControl(page, mode))!.click()
      await expect(page.getByText(XRAY_COPY.adultNote, { exact: true })).toBeVisible()
    }
  }
  await shot(page, 'd6_adult_note')
})

test('f1_elbow_note: an elbow shows the exact partial-reference note', async ({ page }) => {
  await openXrayFixture(page, 'x6_f1_elbow')
  await expect(page.getByTestId('xray-notes')).toContainText(XRAY_COPY.elbowNote)
  await expect(page.getByText(XRAY_COPY.elbowNote, { exact: true })).toHaveCount(1)
  await shot(page, 'f1_elbow_note')
})

test('e6_multiframe: the frames note is shown on the view', async ({ page }) => {
  await openXrayFixture(page, 'x6_e6_multiframe')
  await expect(page.getByTestId('xray-notes')).toContainText(XRAY_COPY.e6Multiframe)
  await shot(page, 'e6_multiframe')
})

test('e7_for_processing: the raw detector note is shown on the view', async ({ page }) => {
  await openXrayFixture(page, 'x6_e7_for_processing')
  await expect(page.getByTestId('xray-notes')).toContainText(XRAY_COPY.e7ForProcessing)
  await shot(page, 'e7_for_processing')
})

test('e9_phone_photo (view): the photo note is shown next to the image', async ({ page }) => {
  await openXrayFixture(page, 'x6_e9_photo')
  await expect(page.getByTestId('xray-notes')).toContainText(XRAY_COPY.e9Photo)
  await shot(page, 'e9_phone_photo_view')
})

test('e10_burned_in (view) / F4: the printed-details warning shows for YES and for a missing tag', async ({ page }) => {
  for (const fixture of ['knee_ap', 'x6_e10_tag_missing']) {
    await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-notes')).toContainText(XRAY_COPY.e10BurnedIn)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  }
  await shot(page, 'e10_burned_in_view')
})

test('labels: the adult and orientation notes are not repeated in the notes list', async ({ page }) => {
  await openXrayFixture(page, 'x6_c2_lateral_no_orientation')
  await expect(page.getByText(XRAY_COPY.adultNote, { exact: true })).toHaveCount(1)
  await expect(page.getByTestId('xray-labels').getByText(XRAY_COPY.orientationNotVerified)).toHaveCount(0)
})

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']

test('labels_a11y: axe finds no violations on the labels, with About closed and open', async ({ page }) => {
  // knee_ap carries a burned-in note, so the notes list is on screen; x6_f1_elbow adds the elbow note
  for (const fixture of ['knee_ap', 'x6_f1_elbow']) {
    await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-notes')).toBeVisible()
    const closed = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(closed.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), `${fixture}, About closed`).toEqual([])
    await page.getByTestId('xray-badge').click()
    await expect(page.getByRole('dialog', { name: ABOUT_COPY.title })).toBeVisible()
    const open = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(open.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), `${fixture}, About open`).toEqual([])
    await page.keyboard.press('Escape')
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  }
})

test('labels: phone width keeps the badge and notes readable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await openXrayFixture(page, 'x6_f1_elbow')
  const badge = (await page.getByTestId('xray-badge').boundingBox())!
  const panel = (await page.locator('.xray-label-panel').boundingBox())!
  expect(badge.x + badge.width).toBeLessThanOrEqual(375)
  expect(panel.x + panel.width).toBeLessThanOrEqual(375)
  expect(badge.y + badge.height).toBeLessThanOrEqual(panel.y) // the chip never covers the text
  await shot(page, 'labels_phone')
})
