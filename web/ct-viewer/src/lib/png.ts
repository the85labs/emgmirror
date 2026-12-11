/**
 * A minimal 8-bit greyscale PNG encoder (Demo 003). Pure functions, no DOM.
 *
 * A canvas can only write RGB(A) PNGs. A phone photo of an X-ray film sent that way is about three times the bytes
 * of the same picture in greyscale, which is all the server keeps (it converts every PNG / JPEG X-ray to 8-bit
 * greyscale for display). Over a phone connection and a tunnel that is the difference between ~10 s and ~30 s.
 * The PNG has only IHDR, IDAT and IEND chunks: no text, EXIF or other metadata.
 */
import { zlibSync } from 'fflate'

/** Luma of RGBA pixels, ITU-R 601-2 (the same weights as Pillow's `convert("L")` on the server). */
export function rgbaToGrey(rgba: Uint8ClampedArray | Uint8Array, W: number, H: number): Uint8Array {
  const out = new Uint8Array(W * H)
  for (let i = 0, p = 0; p < out.length; p++, i += 4) out[p] = Math.round((rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000)
  return out
}

let CRC_TABLE: Uint32Array | null = null
function crc32(bytes: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Encode `grey` (W x H, one byte per pixel) as a PNG; each row gets the filter with the smallest sum (like libpng). */
export function encodeGreyPng(grey: Uint8Array, W: number, H: number): Uint8Array {
  const raw = new Uint8Array(H * (W + 1))
  const cand = [new Uint8Array(W), new Uint8Array(W), new Uint8Array(W), new Uint8Array(W), new Uint8Array(W)]
  for (let y = 0; y < H; y++) {
    const row = grey.subarray(y * W, (y + 1) * W)
    const up = y > 0 ? grey.subarray((y - 1) * W, y * W) : null
    let best = 0
    let bestSum = Infinity
    for (let f = 0; f < 5; f++) {
      const o = cand[f]
      let sum = 0
      for (let x = 0; x < W; x++) {
        const a = x > 0 ? row[x - 1] : 0
        const b = up ? up[x] : 0
        const c = up && x > 0 ? up[x - 1] : 0
        const v = (row[x] - (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 0xff
        o[x] = v
        sum += v < 128 ? v : 256 - v
        if (sum >= bestSum) break
      }
      if (sum < bestSum) {
        bestSum = sum
        best = f
      }
    }
    // the chosen filter's row is complete: a pass only stops early once it can no longer be the smallest
    raw[y * (W + 1)] = best
    raw.set(cand[best], y * (W + 1) + 1)
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, W)
  dv.setUint32(4, H)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // greyscale
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw, { level: 6 })), chunk('IEND', new Uint8Array(0))]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
