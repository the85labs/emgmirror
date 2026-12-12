import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  blackoutRGBA,
  blackValue,
  boxFromPoints,
  clampBox,
  COMPRESSED_MESSAGE,
  moveBox,
  needsAcknowledgement,
  readDicom,
  redactDicom,
  resizeBox,
  type Box,
} from '../src/lib/redact'
import { buildDicom, type DicomFixture } from './dicom_fixture'
import { acceptNotice } from './helpers'

// ANN-78: before an X-ray is uploaded, the user covers printed names with black boxes IN THE BROWSER; only the
// covered image is sent. Every fixture is synthetic: text is rendered into a generated image here, and the job API
// is stubbed so the test captures the exact bytes that would be uploaded.

const JOB = 'abcdef0123456789abcdef78'
const PROMPT = 'Cover any names or details printed on your X-ray.'
const SHOTS = process.env.REDACT_SHOTS // directory for screenshots (optional)

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } })

// ------------------------------------------------------------------------------------------- unit tests [UT]

test.describe('redact lib [UT]', () => {
  test('box geometry stays inside the image', () => {
    expect(boxFromPoints(50, 40, 10, 5, 100, 80)).toEqual({ x: 10, y: 5, w: 40, h: 35 })
    expect(boxFromPoints(-20, -20, 300, 300, 100, 80)).toEqual({ x: 0, y: 0, w: 100, h: 80 })
    expect(clampBox({ x: 98, y: 78, w: 1, h: 1 }, 100, 80)).toEqual({ x: 96, y: 76, w: 4, h: 4 })
    expect(moveBox({ x: 90, y: 10, w: 20, h: 10 }, 30, -30, 100, 80)).toEqual({ x: 80, y: 0, w: 20, h: 10 })
    expect(resizeBox({ x: 10, y: 10, w: 20, h: 10 }, 500, -100, 100, 80)).toEqual({ x: 10, y: 10, w: 90, h: 4 })
    expect(needsAcknowledgement('YES')).toBe(true)
    expect(needsAcknowledgement('unknown')).toBe(true)
    expect(needsAcknowledgement('NO')).toBe(false)
  })

  test('blackoutRGBA sets only boxed pixels to opaque black', () => {
    const W = 6
    const H = 4
    const d = new Uint8ClampedArray(W * H * 4).fill(200)
    blackoutRGBA(d, W, H, [{ x: 1, y: 1, w: 4, h: 2 }])
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const inside = x >= 1 && x < 5 && y >= 1 && y < 3
        expect([d[i], d[i + 1], d[i + 2], d[i + 3]]).toEqual(inside ? [0, 0, 0, 255] : [200, 200, 200, 200])
      }
  })

  const box: Box = { x: 2, y: 1, w: 4, h: 4 }
  const inBox = (x: number, y: number) => x >= 2 && x < 6 && y >= 1 && y < 5

  function check(fx: DicomFixture, black: number) {
    const src = new Uint8Array(buildDicom(fx))
    const info = readDicom(src)
    expect([info.rows, info.cols, info.frames, info.samples]).toEqual([fx.rows, fx.cols, fx.frames ?? 1, fx.samples ?? 1])
    expect(blackValue(info)).toBe(black)
    const out = redactDicom(src, info, [box])
    expect(out.length).toBe(src.length)
    const bps = info.bitsAllocated / 8
    const rd = (b: Uint8Array, i: number) => (bps === 1 ? b[info.pixelOffset + i] : b[info.pixelOffset + 2 * i] | (b[info.pixelOffset + 2 * i + 1] << 8))
    const n = fx.rows * fx.cols
    const s = fx.samples ?? 1
    for (let f = 0; f < (fx.frames ?? 1); f++)
      for (let p = 0; p < n; p++)
        for (let k = 0; k < s; k++) {
          const idx = f * n * s + (s > 1 && fx.planar === 1 ? k * n + p : p * s + k)
          const x = p % fx.cols
          const y = Math.floor(p / fx.cols)
          const want = inBox(x, y) ? black & (bps === 1 ? 0xff : 0xffff) : rd(src, idx)
          expect(rd(out, idx), `frame ${f} pixel ${x},${y} sample ${k}`).toBe(want)
        }
    // every byte outside Pixel Data (and the zeroed icon / overlay) is unchanged
    const changed: number[] = []
    for (let i = 0; i < src.length; i++) {
      const inPixels = i >= info.pixelOffset && i < info.pixelOffset + info.pixelLength
      const inZero = info.zeroRanges.some(([o, l]) => i >= o && i < o + l)
      if (!inPixels && !inZero && out[i] !== src[i]) changed.push(i)
      if (inZero) expect(out[i]).toBe(0)
    }
    expect(changed).toEqual([])
    return info
  }

  const W = 8
  const H = 6
  const ramp = (k = 1, base = 1) => Array.from({ length: W * H * k }, (_, i) => base + (i % 97))

  test('DICOM explicit VR LE, 16-bit MONOCHROME2, two frames', () => {
    const info = check({ rows: H, cols: W, pixels: ramp(2, 1000), frames: 2, bitsStored: 12, burnedIn: 'YES' }, 0)
    expect(info.burnedIn).toBe('YES')
    expect(info.transferSyntax).toBe('1.2.840.10008.1.2.1')
  })

  test('DICOM implicit VR LE, 8-bit MONOCHROME1 with an icon and an overlay (both zeroed)', () => {
    const info = check({ rows: H, cols: W, pixels: ramp(), bitsAllocated: 8, photometric: 'MONOCHROME1', implicit: true, icon: 0xaa, overlayBytes: 8 }, 255)
    expect(info.burnedIn).toBe('unknown')
    expect(info.zeroRanges).toHaveLength(2)
  })

  test('DICOM signed 16-bit MONOCHROME2 uses the lowest value', () => {
    check({ rows: H, cols: W, pixels: ramp(1, 100), signed: true, bitsStored: 16, burnedIn: 'NO' }, -32768)
  })

  test('DICOM RGB, interleaved and planar', () => {
    check({ rows: H, cols: W, pixels: ramp(3, 50), bitsAllocated: 8, samples: 3, planar: 0 }, 0)
    check({ rows: H, cols: W, pixels: ramp(3, 50), bitsAllocated: 8, samples: 3, planar: 1 }, 0)
  })

  test('compressed DICOM is refused with a plain message', () => {
    expect(() => readDicom(new Uint8Array(buildDicom({ rows: H, cols: W, pixels: ramp(), bitsAllocated: 8, compressed: true })))).toThrow(COMPRESSED_MESSAGE)
    expect(() => readDicom(new Uint8Array(200))).toThrow(/couldn't be read/)
  })

  test('no automatic-detection wording in the upload code [CI]', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src')
    for (const f of ['upload/RedactStep.tsx', 'upload/redact.css', 'lib/redact.ts']) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8')
      expect(text, f).not.toMatch(/we detected|detected automatically|automatic(ally)? detect|\bOCR\b/i)
    }
    expect(fs.readFileSync(path.join(dir, 'upload/RedactStep.tsx'), 'utf8')).toContain(`'${PROMPT}'`)
  })
})

// ------------------------------------------------------------------------------------------- browser tests [PW]

const TEXT = { x: 20, y: 18, size: 16, text: 'DOE^JOHN 1970' }

/** A synthetic X-ray-like image (dark gradient, a bright-ish "bone" bar) with seeded white text, encoded in the browser. */
async function textImage(page: Page, W: number, H: number, type: 'image/png' | 'image/jpeg'): Promise<Buffer> {
  const b64 = await page.evaluate(
    ({ W, H, type, T }) => {
      const c = document.createElement('canvas')
      c.width = W
      c.height = H
      const g = c.getContext('2d')!
      for (let x = 0; x < W; x++) {
        const v = 40 + Math.round((x / W) * 60)
        g.fillStyle = `rgb(${v},${v},${v})`
        g.fillRect(x, 0, 1, H)
      }
      g.fillStyle = 'rgb(130,130,130)'
      g.fillRect(W / 2 - 15, 0, 30, H)
      g.fillStyle = '#fff'
      g.font = `bold ${T.size}px sans-serif`
      g.textBaseline = 'top'
      g.fillText(T.text, T.x, T.y)
      return c.toDataURL(type, 0.95).split(',')[1]
    },
    { W, H, type, T: TEXT },
  )
  return Buffer.from(b64, 'base64')
}

/** Text pixels (> 200) of the seeded fixture as a mask, for the DICOM fixture. */
async function textMask(page: Page, W: number, H: number): Promise<Uint8Array> {
  const arr = await page.evaluate(
    ({ W, H, T }) => {
      const c = document.createElement('canvas')
      c.width = W
      c.height = H
      const g = c.getContext('2d')!
      g.fillStyle = '#000'
      g.fillRect(0, 0, W, H)
      g.fillStyle = '#fff'
      g.font = `bold ${T.size}px sans-serif`
      g.textBaseline = 'top'
      g.fillText(T.text, T.x, T.y)
      const d = g.getImageData(0, 0, W, H).data
      const m: number[] = []
      for (let i = 0; i < W * H; i++) m.push(d[i * 4] > 100 ? 1 : 0)
      return m
    },
    { W, H, T: TEXT },
  )
  return Uint8Array.from(arr)
}

/** Decode an image in the browser and return its RGBA pixels. */
async function decode(page: Page, bytes: Buffer, type: string): Promise<{ W: number; H: number; data: number[] }> {
  return page.evaluate(
    async ({ b64, type }) => {
      const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
      const bmp = await createImageBitmap(new Blob([bin], { type }), { imageOrientation: 'from-image' })
      const c = document.createElement('canvas')
      c.width = bmp.width
      c.height = bmp.height
      const g = c.getContext('2d')!
      g.drawImage(bmp, 0, 0)
      return { W: bmp.width, H: bmp.height, data: Array.from(g.getImageData(0, 0, bmp.width, bmp.height).data) }
    },
    { b64: bytes.toString('base64'), type },
  )
}

/** Stub the job API and collect what is uploaded. */
async function captureUploads(page: Page) {
  const cap = { names: [] as string[], parts: [] as Buffer[] }
  await page.route('**/api/jobs?**', (r) => {
    cap.names.push(new URL(r.request().url()).searchParams.get('name') ?? '')
    return r.fulfill({ json: { job: JOB } })
  })
  await page.route(`**/api/jobs/${JOB}/part?**`, (r) => {
    cap.parts.push(r.request().postDataBuffer() ?? Buffer.alloc(0))
    return r.fulfill({ json: { received: 1 } })
  })
  await page.route(`**/api/jobs/${JOB}/start**`, (r) => r.fulfill({ json: { job: JOB, position: 0 } }))
  await page.route(`**/api/jobs/${JOB}`, (r) => r.fulfill({ json: { state: 'running', step: 'reading' } }))
  return { ...cap, body: () => Buffer.concat(cap.parts) }
}

async function chooseFile(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await acceptNotice(page) // ANN-77: the file picker is behind the notice
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Choose a file' }).click()
  await (await chooser).setFiles({ name, mimeType, buffer })
  await expect(page.getByTestId('redact-step')).toBeVisible()
}

/** Client coordinates of an image pixel on the redaction stage. */
async function toClient(page: Page, x: number, y: number) {
  const stage = page.getByTestId('redact-stage')
  await expect(stage).toBeVisible()
  const r = (await stage.boundingBox())!
  const W = Number(await stage.getAttribute('data-width'))
  const H = Number(await stage.getAttribute('data-height'))
  return { x: r.x + (x / W) * r.width, y: r.y + (y / H) * r.height }
}

async function dragMouse(page: Page, from: [number, number], to: [number, number]) {
  const a = await toClient(page, ...from)
  const b = await toClient(page, ...to)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 8 })
  await page.mouse.up()
}

const boxesOf = async (page: Page): Promise<Box[]> =>
  (await page.locator('[data-box]').evaluateAll((els) => els.map((e) => e.getAttribute('data-box')!))).map((s) => {
    const [x, y, w, h] = s.split(',').map(Number)
    return { x, y, w, h }
  })

/** Check a decoded upload: boxed pixels all zero, no text pixels anywhere, everything else as in the original. */
function expectCovered(up: { W: number; H: number; data: number[] }, orig: { W: number; H: number; data: number[] }, boxes: Box[], exact: boolean) {
  expect([up.W, up.H]).toEqual([orig.W, orig.H])
  const inside = (x: number, y: number) => boxes.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)
  let boxed = 0
  let notBlack = 0
  let bright = 0
  let differ = 0
  for (let y = 0; y < up.H; y++)
    for (let x = 0; x < up.W; x++) {
      const i = (y * up.W + x) * 4
      if (inside(x, y)) {
        if (up.data[i] || up.data[i + 1] || up.data[i + 2]) notBlack++
        boxed++
      } else if (exact ? up.data[i] !== orig.data[i] : Math.abs(up.data[i] - orig.data[i]) > 2) differ++
      if (up.data[i] > 200) bright++
    }
  expect(boxed).toBeGreaterThan(0)
  expect(notBlack, 'boxed pixels that are not solid black').toBe(0)
  expect(bright, 'text pixels left in the uploaded image').toBe(0)
  expect(differ, 'pixels outside the boxes changed').toBe(0)
}

test('PNG: a drawn box blacks out the seeded text in the uploaded bytes; upload needs a box or "Nothing to hide"', async ({ page }) => {
  await page.goto('./')
  const W = 320
  const H = 200
  const png = await textImage(page, W, H, 'image/png')
  const orig = await decode(page, png, 'image/png')
  expect(orig.data.filter((v, i) => i % 4 === 0 && v > 200).length).toBeGreaterThan(50) // the text is there
  const cap = await captureUploads(page)
  await chooseFile(page, 'Doe_John_hand.png', 'image/png', png)

  await expect(page.getByRole('heading', { name: PROMPT })).toHaveText(PROMPT)
  const uploadBtn = page.getByRole('button', { name: 'Upload this X-ray' })
  await expect(uploadBtn).toBeDisabled() // PNG: burned-in text unknown, so acknowledgement is required
  await page.getByRole('button', { name: 'Nothing to hide' }).click()
  await expect(uploadBtn).toBeEnabled()
  await page.getByRole('button', { name: 'Nothing to hide' }).click()
  await expect(uploadBtn).toBeDisabled()

  await dragMouse(page, [12, 10], [190, 44])
  await expect(page.locator('[data-box]')).toHaveCount(1)
  await expect(uploadBtn).toBeEnabled()
  // a second box elsewhere, then move it by dragging
  await dragMouse(page, [250, 150], [300, 180])
  const before = (await boxesOf(page))[1]
  await dragMouse(page, [before.x + 10, before.y + 10], [before.x - 10, before.y])
  const moved = (await boxesOf(page))[1]
  expect([moved.x, moved.y]).not.toEqual([before.x, before.y])
  const boxes = await boxesOf(page)
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'redact-png-boxes.png') })
  expect(cap.names).toEqual([]) // nothing leaves the browser before Upload
  await uploadBtn.click()
  await expect(page.getByText('Working on your scan')).toBeVisible()

  expect(cap.names).toEqual(['xray.png'])
  const sent = cap.body()
  expect(sent.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  expect(sent.equals(png)).toBe(false)
  if (SHOTS) {
    fs.writeFileSync(path.join(SHOTS, 'original.png'), png)
    fs.writeFileSync(path.join(SHOTS, 'uploaded-redacted.png'), sent)
  }
  expectCovered(await decode(page, sent, 'image/png'), orig, boxes, true)
})

test('JPEG: re-encoded as PNG without EXIF; boxed text is gone', async ({ page }) => {
  await page.goto('./')
  const W = 320
  const H = 200
  const jpg0 = await textImage(page, W, H, 'image/jpeg')
  // add an EXIF block with a name in it after SOI: it must not be uploaded
  const exifBody = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from('II*\0\x08\0\0\0\0\0Doe^John-EXIF', 'latin1')])
  const app1 = Buffer.alloc(4)
  app1.writeUInt16BE(0xffe1, 0)
  app1.writeUInt16BE(exifBody.length + 2, 2)
  const jpg = Buffer.concat([jpg0.subarray(0, 2), app1, exifBody, jpg0.subarray(2)])
  const orig = await decode(page, jpg, 'image/jpeg')
  const cap = await captureUploads(page)
  await chooseFile(page, 'scan.jpeg', 'image/jpeg', jpg)
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeDisabled()
  await dragMouse(page, [10, 8], [200, 46])
  const boxes = await boxesOf(page)
  await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(cap.names).toEqual(['xray.png'])
  const sent = cap.body()
  expect(sent.subarray(1, 4).toString('latin1')).toBe('PNG')
  expect(sent.includes(Buffer.from('Doe^John', 'latin1'))).toBe(false)
  expect(sent.includes(Buffer.from('Exif', 'latin1'))).toBe(false)
  expectCovered(await decode(page, sent, 'image/png'), orig, boxes, false)
})

async function dicomTextFixture(page: Page, extra: Partial<DicomFixture> = {}) {
  const W = 256
  const H = 160
  const mask = await textMask(page, W, H)
  const pixels = Array.from({ length: W * H }, (_, p) => (mask[p] ? 4000 : 500 + ((p % W) * 4) + (Math.floor(p / W) % 7)))
  const fx: DicomFixture = { rows: H, cols: W, pixels, bitsAllocated: 16, bitsStored: 12, ...extra }
  return { W, H, mask, pixels, fx, bytes: buildDicom(fx) }
}

test('DICOM: covered pixels replace the original Pixel Data before upload; header bytes are unchanged', async ({ page }) => {
  await page.goto('./')
  const { W, H, mask, bytes } = await dicomTextFixture(page, { burnedIn: 'YES' })
  const cap = await captureUploads(page)
  await chooseFile(page, 'Doe_John.dcm', 'application/dicom', bytes)
  const uploadBtn = page.getByRole('button', { name: 'Upload this X-ray' })
  await expect(uploadBtn).toBeDisabled() // BurnedInAnnotation YES
  await dragMouse(page, [10, 8], [200, 44])
  const boxes = await boxesOf(page)
  if (SHOTS) await page.getByTestId('redact-step').screenshot({ path: path.join(SHOTS, 'redact-dicom.png') })
  await uploadBtn.click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(cap.names).toEqual(['xray.dcm'])

  const sent = new Uint8Array(cap.body())
  const src = new Uint8Array(bytes)
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'uploaded-redacted.dcm'), sent)
  expect(sent.length).toBe(src.length)
  const info = readDicom(sent)
  expect(Buffer.from(sent.subarray(0, info.pixelOffset)).equals(Buffer.from(src.subarray(0, info.pixelOffset)))).toBe(true)
  const px = (b: Uint8Array, p: number) => b[info.pixelOffset + 2 * p] | (b[info.pixelOffset + 2 * p + 1] << 8)
  const inside = (x: number, y: number) => boxes.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)
  let textLeft = 0
  let textPixels = 0
  const notBlack: string[] = []
  let changedOutside = 0
  for (let p = 0; p < W * H; p++) {
    const x = p % W
    const y = Math.floor(p / W)
    if (mask[p]) textPixels++
    if (px(sent, p) === 4000) textLeft++
    if (inside(x, y)) {
      if (px(sent, p) !== 0) notBlack.push(`${x},${y}`)
    } else if (px(sent, p) !== px(src, p)) changedOutside++
  }
  expect(notBlack, 'boxed pixels that are not zero').toEqual([])
  expect(changedOutside, 'pixels outside the boxes changed').toBe(0)
  expect(textPixels).toBeGreaterThan(50)
  expect(textLeft, 'unredacted text pixel values in the uploaded Pixel Data').toBe(0)
})

test('DICOM with BurnedInAnnotation NO: the step is offered but optional', async ({ page }) => {
  await page.goto('./')
  const { bytes } = await dicomTextFixture(page, { burnedIn: 'NO' })
  const cap = await captureUploads(page)
  await chooseFile(page, 'a.dcm', 'application/dicom', bytes)
  await expect(page.getByRole('heading', { name: PROMPT })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add a box' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeEnabled()
  await page.getByRole('button', { name: 'Upload this X-ray' }).click()
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expect(cap.body().equals(bytes)).toBe(true) // nothing drawn, nothing changed
})

test('compressed DICOM: redaction is refused with a plain message and nothing can be uploaded', async ({ page }) => {
  await page.goto('./')
  const W = 16
  const bytes = buildDicom({ rows: W, cols: W, pixels: new Array(W * W).fill(9), bitsAllocated: 8, compressed: true })
  const cap = await captureUploads(page)
  await chooseFile(page, 'c.dcm', 'application/dicom', bytes)
  await expect(page.getByRole('alert')).toHaveText(COMPRESSED_MESSAGE)
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeDisabled()
  await page.getByRole('button', { name: 'Choose another file' }).click()
  await expect(page.getByText('Drop the scan here')).toBeVisible()
  expect(cap.names).toEqual([])
})

test('keyboard only: add, move, resize and delete boxes, then upload', async ({ page }) => {
  await page.goto('./')
  const W = 320
  const H = 200
  const png = await textImage(page, W, H, 'image/png')
  const orig = await decode(page, png, 'image/png')
  const cap = await captureUploads(page)
  const tabTo = async (name: string | RegExp, role: 'button' | 'checkbox' = 'button') => {
    const target = page.getByRole(role, { name })
    for (let i = 0; i < 30 && !(await target.evaluate((el) => el === document.activeElement).catch(() => false)); i++) await page.keyboard.press('Tab')
    await expect(target).toBeFocused()
  }
  // ANN-77: the notice comes first, also by keyboard
  await tabTo(/I have read this notice/, 'checkbox')
  await page.keyboard.press('Space')
  await tabTo(/I am 18 or older/, 'checkbox')
  await page.keyboard.press('Space')
  await tabTo('Continue to upload')
  await page.keyboard.press('Enter')
  await expect(page.getByText('Drop the scan here')).toBeVisible()
  // the operating system's file dialog is outside the page: hand the file to the input directly (no pointer used)
  await page.locator('input[type=file][multiple]:not([webkitdirectory])').setInputFiles({ name: 'k.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByTestId('redact-step')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeDisabled()

  await tabTo('Add a box')
  await page.keyboard.press('Enter')
  const box1 = page.locator('[data-box]').first()
  await expect(box1).toBeFocused()
  const start = (await boxesOf(page))[0]
  expect(start).toEqual({ x: 16, y: 10, w: 80, h: 20 }) // defaultBox(320, 200)
  const step = 3 // keyStep(320, 200)
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  for (let i = 0; i < 40; i++) await page.keyboard.press('Shift+ArrowRight')
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  const b1 = (await boxesOf(page))[0]
  expect(b1).toEqual({ x: 16, y: 10 + step - 3 * step, w: 80 + 40 * step, h: 20 + 5 * step }) // { 16, 4, 200, 35 }
  await expect(page.getByRole('button', { name: 'Upload this X-ray' })).toBeEnabled()

  // a second box, deleted again with the Delete key
  await tabTo('Add a box')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-box]')).toHaveCount(2)
  await expect(page.locator('[data-box]').nth(1)).toBeFocused()
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-box]')).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Add a box' })).toBeFocused()
  if (SHOTS) await page.getByTestId('redact-step').screenshot({ path: path.join(SHOTS, 'redact-keyboard.png') })

  await tabTo('Upload this X-ray')
  await page.keyboard.press('Enter')
  await expect(page.getByText('Working on your scan')).toBeVisible()
  expectCovered(await decode(page, cap.body(), 'image/png'), orig, [b1], true)
})

test('axe: the redaction step has no accessibility violations', async ({ page }) => {
  await page.goto('./')
  const png = await textImage(page, 320, 200, 'image/png')
  await chooseFile(page, 'a.png', 'image/png', png)
  await page.getByRole('button', { name: 'Add a box' }).click()
  await expect(page.locator('[data-box]')).toHaveCount(1)
  const result = await new AxeBuilder({ page }).include('[data-testid=xray-confirm]').analyze()
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
  // no automatic-detection promise anywhere on the page [H5]
  await expect(page.getByTestId('xray-confirm')).not.toContainText(/we detected|detected automatically|automatically detect|automatic/i)
  await expect(page.getByText(PROMPT, { exact: true })).toHaveCount(1)
})

test.describe('touch', () => {
  test.use({ hasTouch: true })

  test('a box can be drawn and resized with touch', async ({ page }) => {
    await page.goto('./')
    const png = await textImage(page, 320, 200, 'image/png')
    const orig = await decode(page, png, 'image/png')
    const cap = await captureUploads(page)
    await chooseFile(page, 't.png', 'image/png', png)
    const cdp = await page.context().newCDPSession(page)
    const touch = async (from: [number, number], to: [number, number]) => {
      const a = await toClient(page, ...from)
      const b = await toClient(page, ...to)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y }] })
      for (let k = 1; k <= 8; k++)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + ((b.x - a.x) * k) / 8, y: a.y + ((b.y - a.y) * k) / 8 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await touch([12, 10], [120, 40])
    await expect(page.locator('[data-box]')).toHaveCount(1)
    const b0 = (await boxesOf(page))[0]
    // drag the corner handle to make it larger
    await touch([b0.x + b0.w - 2, b0.y + b0.h - 2], [200, 46])
    const b1 = (await boxesOf(page))[0]
    expect(b1.w).toBeGreaterThan(b0.w)
    expect([b1.x, b1.y]).toEqual([b0.x, b0.y])
    await page.getByRole('button', { name: 'Upload this X-ray' }).click()
    await expect(page.getByText('Working on your scan')).toBeVisible()
    expectCovered(await decode(page, cap.body(), 'image/png'), orig, [b1], true)
  })
})
