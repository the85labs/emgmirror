import { expect, test } from '@playwright/test'
import { ABOUT_COPY, ERROR_COPY, WARNING_COPY, XRAY_COPY } from '../src/xray/copy'
import { CONFIRM_COPY, VIEW_NAMES } from '../src/xray/confirmCopy'
import { openXrayFixture } from './xrayHelpers'

// ANN-67 D5 copy lint (X6). X-ray-mode strings (UI, alt text, marketing copy) must not use these words or phrases
// (case-insensitive, whole words). The only exceptions are the EXACT strings D1 and D2 below: editing either one
// in src/xray/copy.ts without updating ALLOWED_EXACT makes this spec fail.

export const BANNED = [
  'diagnose', 'diagnosis', 'fracture', 'normal', 'abnormal', 'injury', 'detect', 'detected', 'break', 'finding',
  'healthy', 'accurate', 'analysis', 'reconstruct', 'measure', 'your bones', 'true size', 'AI reads',
  '3D from your X-ray',
]

const ALLOWED_EXACT = [
  // D1
  'Reference anatomy, not your bones.',
  // D2
  'This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show your bones, their shape, size or any injury.',
]

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PATTERNS = BANNED.map((w) => ({ word: w, re: new RegExp(`(^|[^\\p{L}\\p{N}])${escape(w)}(?=$|[^\\p{L}\\p{N}])`, 'iu') }))

/** Banned words found in `texts`, after removing the exact allow-listed strings. */
export function lint(texts: string[]): { text: string; word: string }[] {
  const out: { text: string; word: string }[] = []
  for (const raw of texts) {
    let text = raw
    for (const allowed of ALLOWED_EXACT) text = text.split(allowed).join(' ')
    for (const { word, re } of PATTERNS) if (re.test(text)) out.push({ text: raw, word })
  }
  return out
}

/** Every string a copy module exports (functions are called with sample arguments). */
function strings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj]
  if (typeof obj === 'function') return [String((obj as (...a: string[]) => unknown)('Left', 'Right', 'Knee'))]
  if (obj && typeof obj === 'object') return Object.values(obj).flatMap(strings)
  return []
}

test('d5_copy_lint: the lint catches a seeded banned word (self-test)', () => {
  expect(lint(['This looks normal.']).map((v) => v.word)).toEqual(['normal'])
  expect(lint(['No fracture was detected.']).map((v) => v.word).sort()).toEqual(['detected', 'fracture'])
  expect(lint(['AI reads your scan'])).toHaveLength(1)
  expect(lint(['3D from your X-ray, instantly'])).toHaveLength(1)
  expect(lint(['A measurement-free view.', 'Abnormality', 'breakfast'])).toEqual([]) // whole words only
  // an allow-listed string passes only when it is byte-for-byte identical
  expect(lint([ALLOWED_EXACT[0]])).toEqual([])
  expect(lint(['Reference anatomy, not your bones!'])).toHaveLength(1)
})

test('d5_copy_lint: every exported X-ray copy string is clean', () => {
  const all = [...strings(XRAY_COPY), ...strings(WARNING_COPY), ...strings(ERROR_COPY), ...strings(ABOUT_COPY)]
  expect(all.length).toBeGreaterThan(40)
  expect(lint(all)).toEqual([])
})

test('d5_copy_lint: the confirm form\'s own copy (confirmCopy.ts, X4) is clean, with the same allow-list', () => {
  const form = [...strings(CONFIRM_COPY), ...strings(VIEW_NAMES)]
  expect(form.length).toBeGreaterThan(15)
  expect(lint(form)).toEqual([])
})

test('d5_copy_lint: the photo strings (P1 flip, P4 HEIC) are exact, lint-clean and not allow-listed', () => {
  expect(XRAY_COPY.photoOrientationNote).toBe('Orientation not checked. If left and right look swapped, tap Flip.')
  expect(XRAY_COPY.flipImage).toBe('Flip image')
  expect(XRAY_COPY.heicMessage).toBe("iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it again.")
  const photo = [XRAY_COPY.photoOrientationNote, XRAY_COPY.flipImage, XRAY_COPY.heicMessage]
  expect(lint(photo)).toEqual([])
  for (const s of photo) expect(ALLOWED_EXACT).not.toContain(s) // they pass the lint on their own, not by exception
  expect(strings(XRAY_COPY)).toEqual(expect.arrayContaining(photo)) // and the exported-strings scan covers them
})

test('d5_copy_lint: the allow-list is exactly D1 and D2 as they are in copy.ts', () => {
  expect(ALLOWED_EXACT).toEqual([XRAY_COPY.badge, XRAY_COPY.subline])
  // without the allow-list both would be flagged, so editing either string trips the lint until the list matches
  expect(lint([XRAY_COPY.badge.replace('.', '')]).length + lint([XRAY_COPY.subline.replace('.', '')]).length).toBeGreaterThan(0)
})

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

// The view fixtures (X6) and the confirm form in its own states (X4: PNG without tags, SKULL, laterality U, a
// description-only suggestion), so every string the user can see in each state is linted.
const FIXTURES = [
  'knee_ap', 'knee_ap_unconfirmed', 'x6_f1_elbow', 'x6_e9_photo', 'x6_e6_multiframe', 'x6_d4_side_override',
  'x4_e1_png', 'x4_e2_skull', 'x4_e3_knee_u', 'x4_a3_suggestion',
]
for (const fixture of FIXTURES) {
  test(`d5_copy_lint: rendered X-ray text, alt text and labels are clean (${fixture})`, async ({ page }) => {
    await openXrayFixture(page, fixture)
    await expect(page.getByTestId('xray-reference')).toBeVisible()
    const collect = () =>
      page.evaluate(() => {
        const root = document.body
        const attrs = [...root.querySelectorAll('[alt],[aria-label],[title],[placeholder]')].flatMap((el) =>
          ['alt', 'aria-label', 'title', 'placeholder'].map((a) => el.getAttribute(a) ?? '').filter(Boolean),
        )
        return [root.innerText, ...attrs, document.title]
      })
    const seen = await collect()
    // the lint must really have seen the confirm form's copy in the form states (not an empty page)
    if (fixture.startsWith('x4_') || fixture === 'knee_ap_unconfirmed') {
      expect(seen.join('\n')).toContain(CONFIRM_COPY.bodyArea)
      expect(seen.join('\n')).toContain(CONFIRM_COPY.confirm)
    }
    expect(lint(seen)).toEqual([])
    const badge = page.getByTestId('xray-badge')
    if (await badge.count()) {
      await badge.click()
      await expect(page.getByTestId('xray-about')).toBeVisible()
      expect(lint(await collect())).toEqual([])
    }
  })
}
