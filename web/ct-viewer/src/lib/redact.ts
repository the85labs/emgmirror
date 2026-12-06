/**
 * Covering printed names on an X-ray in the browser before upload (ANN-78).
 *
 * Pure functions only (no DOM): box geometry, blacking out RGBA pixels, and reading / rewriting an uncompressed
 * DICOM file so that the covered pixels are replaced in its Pixel Data. The upload page (`upload/RedactStep.tsx`)
 * uses them; the Playwright tests import them directly as unit tests.
 *
 * DICOM support: Explicit VR Little Endian and Implicit VR Little Endian, 8 or 16 bits allocated,
 * MONOCHROME1 / MONOCHROME2 / RGB (interleaved or planar), one or more frames. Every frame is covered.
 * Compressed (encapsulated) Pixel Data is refused with `COMPRESSED_MESSAGE`; other encodings with
 * `UNSUPPORTED_MESSAGE`. Only Pixel Data values inside the boxes change, plus two places that can hold a second
 * copy of printed text and are zeroed whole: the Icon Image Sequence thumbnail and overlay planes (60xx,3000).
 * No other byte of the file changes; in particular Burned In Annotation (0028,0301) is left as it was, because a
 * box drawn by the user is not a check that nothing else is printed on the image.
 */
import * as dp from 'dicom-parser'

// dicom-parser is a UMD bundle: Vite exposes it as a namespace, Node (the unit tests) as a default export.
const dicomParser = ((dp as unknown as { default?: typeof dp }).default ?? dp) as typeof dp

/** A box in image pixels: left, top, width, height (integers, inside the image). */
export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export const MIN_BOX = 4

/** Keep a box inside a `W` x `H` image, with whole-pixel edges and at least `MIN_BOX` pixels a side (when it fits). */
export function clampBox(b: Box, W: number, H: number): Box {
  const w = Math.max(Math.min(MIN_BOX, W), Math.min(W, Math.round(b.w)))
  const h = Math.max(Math.min(MIN_BOX, H), Math.min(H, Math.round(b.h)))
  const x = Math.min(Math.max(0, Math.round(b.x)), W - w)
  const y = Math.min(Math.max(0, Math.round(b.y)), H - h)
  return { x, y, w, h }
}

/** The box spanned by two corner points (in any order), clamped to the image. */
export function boxFromPoints(x0: number, y0: number, x1: number, y1: number, W: number, H: number): Box {
  const l = Math.max(0, Math.min(x0, x1))
  const t = Math.max(0, Math.min(y0, y1))
  const r = Math.min(W, Math.max(x0, x1))
  const b = Math.min(H, Math.max(y0, y1))
  return clampBox({ x: Math.floor(l), y: Math.floor(t), w: Math.ceil(r) - Math.floor(l), h: Math.ceil(b) - Math.floor(t) }, W, H)
}

export function moveBox(b: Box, dx: number, dy: number, W: number, H: number): Box {
  return clampBox({ ...b, x: b.x + dx, y: b.y + dy }, W, H)
}

/** Grow or shrink from the bottom-right corner; the top-left corner stays put. */
export function resizeBox(b: Box, dw: number, dh: number, W: number, H: number): Box {
  return clampBox({ x: b.x, y: b.y, w: Math.min(W - b.x, b.w + dw), h: Math.min(H - b.y, b.h + dh) }, W, H)
}

/** A new box for the keyboard "Add a box" button: a quarter of the width, a tenth of the height, near the top left. */
export function defaultBox(W: number, H: number, index = 0): Box {
  const w = Math.round(W / 4)
  const h = Math.round(H / 10)
  const step = Math.round(Math.min(W, H) / 20) * (index % 5)
  return clampBox({ x: Math.round(W / 20) + step, y: Math.round(H / 20) + step, w, h }, W, H)
}

/** Keyboard step for moving / resizing: about 1% of the image, at least one pixel. */
export function keyStep(W: number, H: number): number {
  return Math.max(1, Math.round(Math.max(W, H) / 100))
}

/** The part of a box inside the image, without the minimum size of `clampBox` (used when covering pixels). */
export function clipBox(b: Box, W: number, H: number): Box {
  const x = Math.max(0, Math.floor(b.x))
  const y = Math.max(0, Math.floor(b.y))
  return { x, y, w: Math.max(0, Math.min(W, Math.ceil(b.x + b.w)) - x), h: Math.max(0, Math.min(H, Math.ceil(b.y + b.h)) - y) }
}

/** Set every pixel inside the boxes to opaque black, in place (RGBA, 4 bytes per pixel). */
export function blackoutRGBA(data: Uint8ClampedArray | Uint8Array, W: number, H: number, boxes: Box[]): void {
  for (const raw of boxes) {
    const b = clipBox(raw, W, H)
    for (let y = b.y; y < b.y + b.h; y++) {
      for (let x = b.x; x < b.x + b.w; x++) {
        const i = (y * W + x) * 4
        data[i] = 0
        data[i + 1] = 0
        data[i + 2] = 0
        data[i + 3] = 255
      }
    }
  }
}

export type BurnedIn = 'YES' | 'NO' | 'unknown'

/** The user must draw a box or press "Nothing to hide" unless the file itself says there is no burned-in text. */
export function needsAcknowledgement(burnedIn: BurnedIn): boolean {
  return burnedIn !== 'NO'
}

// ------------------------------------------------------------------------------------------------- DICOM

export const COMPRESSED_MESSAGE = 'This DICOM file is compressed; please export it as PNG or uncompressed DICOM.'
export const UNSUPPORTED_MESSAGE = "This DICOM file is stored in a way that can't be edited here; please export it as PNG or uncompressed DICOM."
export const UNREADABLE_MESSAGE = "This file couldn't be read as a DICOM image. Choose another file, or export the X-ray as PNG."

export class RedactError extends Error {}

const EXPLICIT_LE = '1.2.840.10008.1.2.1'
const IMPLICIT_LE = '1.2.840.10008.1.2'
/** Transfer syntaxes whose Pixel Data is native but which this module does not rewrite. */
const NATIVE_OTHER = new Set(['1.2.840.10008.1.2.2', '1.2.840.10008.1.2.1.99'])

export interface DicomImage {
  transferSyntax: string
  rows: number
  cols: number
  frames: number
  samples: number
  planar: number
  bitsAllocated: number
  bitsStored: number
  signed: boolean
  photometric: 'MONOCHROME1' | 'MONOCHROME2' | 'RGB'
  burnedIn: BurnedIn
  slope: number
  intercept: number
  windowCenter?: number
  windowWidth?: number
  /** byte offset and length of the Pixel Data value in the file */
  pixelOffset: number
  pixelLength: number
  /** other places that can hold a copy of printed text, zeroed whole: [offset, length] */
  zeroRanges: [number, number][]
}

function hasDicm(bytes: Uint8Array): boolean {
  return bytes.length > 132 && bytes[128] === 0x44 && bytes[129] === 0x49 && bytes[130] === 0x43 && bytes[131] === 0x4d
}

/** Read the image description of a DICOM file; throws `RedactError` with a plain message when it can't be covered here. */
export function readDicom(bytes: Uint8Array): DicomImage {
  if (!hasDicm(bytes)) throw new RedactError(UNREADABLE_MESSAGE)
  let ds: dp.DataSet
  try {
    ds = dicomParser.parseDicom(bytes)
  } catch {
    // never echo the parser's text: it can quote header values
    throw new RedactError(UNREADABLE_MESSAGE)
  }
  const ts = (ds.string('x00020010') ?? '').replace(/\0/g, '').trim()
  const pixel = ds.elements.x7fe00010
  if (!pixel) throw new RedactError(UNREADABLE_MESSAGE)
  if (pixel.encapsulatedPixelData || (ts && ts !== EXPLICIT_LE && ts !== IMPLICIT_LE && !NATIVE_OTHER.has(ts))) throw new RedactError(COMPRESSED_MESSAGE)
  if (ts !== EXPLICIT_LE && ts !== IMPLICIT_LE) throw new RedactError(UNSUPPORTED_MESSAGE)

  const rows = ds.uint16('x00280010') ?? 0
  const cols = ds.uint16('x00280011') ?? 0
  const samples = ds.uint16('x00280002') ?? 1
  const bitsAllocated = ds.uint16('x00280100') ?? 0
  const bitsStored = ds.uint16('x00280101') ?? bitsAllocated
  const signed = (ds.uint16('x00280103') ?? 0) === 1
  const planar = ds.uint16('x00280006') ?? 0
  const frames = Math.max(1, ds.intString('x00280008') ?? 1)
  const photometric = (ds.string('x00280004') ?? '').trim().toUpperCase()
  if (!rows || !cols) throw new RedactError(UNREADABLE_MESSAGE)
  if (bitsAllocated !== 8 && bitsAllocated !== 16) throw new RedactError(UNSUPPORTED_MESSAGE)
  if (bitsStored < 1 || bitsStored > bitsAllocated) throw new RedactError(UNSUPPORTED_MESSAGE)
  const mono = photometric === 'MONOCHROME1' || photometric === 'MONOCHROME2'
  if (!((mono && samples === 1) || (photometric === 'RGB' && samples === 3))) throw new RedactError(UNSUPPORTED_MESSAGE)
  const need = rows * cols * samples * (bitsAllocated / 8) * frames
  if (pixel.length < need || pixel.dataOffset + need > bytes.length) throw new RedactError(UNREADABLE_MESSAGE)

  const bia = (ds.string('x00280301') ?? '').trim().toUpperCase()
  const zeroRanges: [number, number][] = []
  // Icon Image Sequence: a thumbnail of the same image, with the same printed text
  for (const item of ds.elements.x00880200?.items ?? []) {
    const icon = item.dataSet?.elements.x7fe00010
    if (!icon) continue
    if (icon.encapsulatedPixelData && icon.fragments) for (const f of icon.fragments) zeroRanges.push([f.position, f.length])
    else zeroRanges.push([icon.dataOffset, icon.length])
  }
  // overlay planes (60xx,3000) can hold annotation text drawn over the image
  for (const [tag, el] of Object.entries(ds.elements)) {
    if (/^x60[0-9a-f]{2}3000$/i.test(tag) && parseInt(tag.slice(3, 5), 16) % 2 === 0) zeroRanges.push([el.dataOffset, el.length])
  }
  return {
    transferSyntax: ts,
    rows,
    cols,
    frames,
    samples,
    planar,
    bitsAllocated,
    bitsStored,
    signed,
    photometric: photometric as DicomImage['photometric'],
    burnedIn: bia === 'YES' ? 'YES' : bia === 'NO' ? 'NO' : 'unknown',
    slope: ds.floatString('x00281053') ?? 1,
    intercept: ds.floatString('x00281052') ?? 0,
    windowCenter: ds.floatString('x00281050'),
    windowWidth: ds.floatString('x00281051'),
    pixelOffset: pixel.dataOffset,
    pixelLength: pixel.length,
    zeroRanges,
  }
}

/** The stored value that shows as black: lowest for MONOCHROME2 and RGB, highest for MONOCHROME1. */
export function blackValue(info: Pick<DicomImage, 'photometric' | 'bitsStored' | 'signed'>): number {
  const { photometric, bitsStored, signed } = info
  if (photometric === 'MONOCHROME1') return signed ? 2 ** (bitsStored - 1) - 1 : 2 ** bitsStored - 1
  if (photometric === 'MONOCHROME2' && signed) return -(2 ** (bitsStored - 1))
  return 0
}

/** Byte offset of sample `s` of pixel (x, y) in frame `f`, relative to the start of Pixel Data. */
function sampleOffset(info: DicomImage, f: number, x: number, y: number, s: number): number {
  const bpsamp = info.bitsAllocated / 8
  const frameBytes = info.rows * info.cols * info.samples * bpsamp
  const px = y * info.cols + x
  const idx = info.samples > 1 && info.planar === 1 ? s * info.rows * info.cols + px : px * info.samples + s
  return f * frameBytes + idx * bpsamp
}

/**
 * A copy of the file with every pixel inside the boxes set to black in every frame, and the icon / overlay copies
 * zeroed. All other bytes are unchanged (the value lengths do not change, so nothing else needs rewriting).
 */
export function redactDicom(bytes: Uint8Array, info: DicomImage, boxes: Box[]): Uint8Array {
  const out = new Uint8Array(bytes)
  const view = new DataView(out.buffer, out.byteOffset + info.pixelOffset, info.pixelLength)
  const black = blackValue(info)
  const sampleBlack = info.photometric === 'RGB' ? 0 : black
  for (let f = 0; f < info.frames; f++) {
    for (const raw of boxes) {
      const b = clipBox(raw, info.cols, info.rows)
      for (let y = b.y; y < b.y + b.h; y++) {
        for (let x = b.x; x < b.x + b.w; x++) {
          for (let s = 0; s < info.samples; s++) {
            const o = sampleOffset(info, f, x, y, s)
            if (info.bitsAllocated === 8) view.setUint8(o, sampleBlack & 0xff)
            else view.setUint16(o, sampleBlack & 0xffff, true)
          }
        }
      }
    }
  }
  for (const [o, n] of info.zeroRanges) out.fill(0, o, o + n)
  return out
}

/** Read one stored sample as a number (sign-extended from Bits Stored when signed). */
function readSample(view: DataView, o: number, info: DicomImage): number {
  let v = info.bitsAllocated === 8 ? view.getUint8(o) : view.getUint16(o, true)
  const mask = 2 ** info.bitsStored - 1
  v &= mask
  if (info.signed && v >= 2 ** (info.bitsStored - 1)) v -= 2 ** info.bitsStored
  return v
}

/**
 * An 8-bit RGBA picture of frame 0 for the user to draw on: the file's own window when it has one, else the full
 * value range; MONOCHROME1 is shown inverted (bone bright) like any viewer would.
 */
export function dicomPreviewRGBA(bytes: Uint8Array, info: DicomImage): Uint8ClampedArray<ArrayBuffer> {
  const n = info.rows * info.cols
  const out = new Uint8ClampedArray(n * 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset + info.pixelOffset, info.pixelLength)
  if (info.photometric === 'RGB') {
    const scale = info.bitsAllocated === 16 ? 1 / 257 : 1
    for (let y = 0; y < info.rows; y++)
      for (let x = 0; x < info.cols; x++) {
        const i = (y * info.cols + x) * 4
        for (let s = 0; s < 3; s++) out[i + s] = readSample(view, sampleOffset(info, 0, x, y, s), info) * scale
        out[i + 3] = 255
      }
    return out
  }
  const values = new Float64Array(n)
  let lo = Infinity
  let hi = -Infinity
  for (let p = 0; p < n; p++) {
    const v = readSample(view, sampleOffset(info, 0, p % info.cols, Math.floor(p / info.cols), 0), info) * info.slope + info.intercept
    values[p] = v
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  let c = (lo + hi) / 2
  let w = Math.max(1, hi - lo)
  if (info.windowCenter !== undefined && info.windowWidth !== undefined && info.windowWidth > 0) {
    c = info.windowCenter
    w = info.windowWidth
  }
  const invert = info.photometric === 'MONOCHROME1'
  for (let p = 0; p < n; p++) {
    let g = ((values[p] - (c - 0.5)) / Math.max(1, w - 1) + 0.5) * 255
    g = Math.min(255, Math.max(0, g))
    if (invert) g = 255 - g
    const i = p * 4
    out[i] = out[i + 1] = out[i + 2] = g
    out[i + 3] = 255
  }
  return out
}
