/** Synthetic DICOM Part 10 files for the ANN-78 tests (no patient data: every value is made up here). */

export interface DicomFixture {
  rows: number
  cols: number
  /** samples in file order (frame, then pixel, then sample; or planar when `planar` is 1) */
  pixels: number[]
  bitsAllocated?: 8 | 16
  bitsStored?: number
  signed?: boolean
  samples?: 1 | 3
  planar?: 0 | 1
  frames?: number
  photometric?: 'MONOCHROME1' | 'MONOCHROME2' | 'RGB'
  burnedIn?: 'YES' | 'NO'
  implicit?: boolean
  /** a 4 x 4 8-bit icon thumbnail filled with this value */
  icon?: number
  /** an overlay plane (6000,3000) of this many bytes, filled with 0xff */
  overlayBytes?: number
  /** encapsulated (JPEG baseline transfer syntax) Pixel Data holding these bytes as one fragment */
  compressed?: boolean
  windowCenter?: number
  windowWidth?: number
}

const TS_EXPLICIT = '1.2.840.10008.1.2.1'
const TS_IMPLICIT = '1.2.840.10008.1.2'
const TS_JPEG = '1.2.840.10008.1.2.4.50'
const LONG_VR = new Set(['OB', 'OW', 'SQ', 'UN', 'UT', 'OF'])

type El = { group: number; elem: number; vr: string; value: Buffer; undefinedLength?: boolean }

const str = (s: string, vr: string) => {
  const b = Buffer.from(s, 'latin1')
  return b.length % 2 ? Buffer.concat([b, Buffer.from(vr === 'UI' ? [0] : [0x20])]) : b
}
const us = (n: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}

function encode(els: El[], implicit: boolean): Buffer {
  const out: Buffer[] = []
  for (const e of [...els].sort((a, b) => a.group - b.group || a.elem - b.elem)) {
    const tag = Buffer.alloc(4)
    tag.writeUInt16LE(e.group, 0)
    tag.writeUInt16LE(e.elem, 2)
    const len = e.undefinedLength ? 0xffffffff : e.value.length
    if (implicit) {
      const l = Buffer.alloc(4)
      l.writeUInt32LE(len)
      out.push(tag, l, e.value)
    } else if (LONG_VR.has(e.vr)) {
      const h = Buffer.alloc(8)
      h.write(e.vr, 0, 'latin1')
      h.writeUInt32LE(len, 4)
      out.push(tag, h, e.value)
    } else {
      const h = Buffer.alloc(4)
      h.write(e.vr, 0, 'latin1')
      h.writeUInt16LE(len, 2)
      out.push(tag, h, e.value)
    }
  }
  return Buffer.concat(out)
}

function item(content: Buffer): Buffer {
  const h = Buffer.alloc(8)
  h.writeUInt16LE(0xfffe, 0)
  h.writeUInt16LE(0xe000, 2)
  h.writeUInt32LE(content.length, 4)
  return Buffer.concat([h, content])
}

export function buildDicom(f: DicomFixture): Buffer {
  const bitsAllocated = f.bitsAllocated ?? 16
  const bitsStored = f.bitsStored ?? bitsAllocated
  const samples = f.samples ?? 1
  const photometric = f.photometric ?? (samples === 3 ? 'RGB' : 'MONOCHROME2')
  const implicit = !!f.implicit
  const ts = f.compressed ? TS_JPEG : implicit ? TS_IMPLICIT : TS_EXPLICIT
  const sop = '1.2.840.10008.5.1.4.1.1.1.1'
  const meta: El[] = [
    { group: 2, elem: 1, vr: 'OB', value: Buffer.from([0, 1]) },
    { group: 2, elem: 2, vr: 'UI', value: str(sop, 'UI') },
    { group: 2, elem: 3, vr: 'UI', value: str('2.25.1234567890', 'UI') },
    { group: 2, elem: 0x10, vr: 'UI', value: str(ts, 'UI') },
    { group: 2, elem: 0x12, vr: 'UI', value: str('2.25.42', 'UI') },
  ]
  const metaBody = encode(meta, false)
  const gl = Buffer.alloc(4)
  gl.writeUInt32LE(metaBody.length)
  const metaAll = Buffer.concat([encode([{ group: 2, elem: 0, vr: 'UL', value: gl }], false), metaBody])

  let pixel: Buffer
  if (bitsAllocated === 8) pixel = Buffer.from(f.pixels.map((v) => v & 0xff))
  else {
    pixel = Buffer.alloc(f.pixels.length * 2)
    f.pixels.forEach((v, i) => pixel.writeUInt16LE(v & 0xffff, i * 2))
  }
  if (pixel.length % 2) pixel = Buffer.concat([pixel, Buffer.from([0])])

  const body: El[] = [
    { group: 8, elem: 0x16, vr: 'UI', value: str(sop, 'UI') },
    { group: 8, elem: 0x18, vr: 'UI', value: str('2.25.1234567890', 'UI') },
    { group: 8, elem: 0x60, vr: 'CS', value: str('DX', 'CS') },
    { group: 0x10, elem: 0x10, vr: 'PN', value: str('Synthetic^Fixture', 'PN') },
    { group: 0x28, elem: 2, vr: 'US', value: us(samples) },
    { group: 0x28, elem: 4, vr: 'CS', value: str(photometric, 'CS') },
    { group: 0x28, elem: 0x10, vr: 'US', value: us(f.rows) },
    { group: 0x28, elem: 0x11, vr: 'US', value: us(f.cols) },
    { group: 0x28, elem: 0x100, vr: 'US', value: us(bitsAllocated) },
    { group: 0x28, elem: 0x101, vr: 'US', value: us(bitsStored) },
    { group: 0x28, elem: 0x102, vr: 'US', value: us(bitsStored - 1) },
    { group: 0x28, elem: 0x103, vr: 'US', value: us(f.signed ? 1 : 0) },
  ]
  if (samples === 3) body.push({ group: 0x28, elem: 6, vr: 'US', value: us(f.planar ?? 0) })
  if ((f.frames ?? 1) > 1) body.push({ group: 0x28, elem: 8, vr: 'IS', value: str(String(f.frames), 'IS') })
  if (f.burnedIn) body.push({ group: 0x28, elem: 0x301, vr: 'CS', value: str(f.burnedIn, 'CS') })
  if (f.windowCenter !== undefined) body.push({ group: 0x28, elem: 0x1050, vr: 'DS', value: str(String(f.windowCenter), 'DS') })
  if (f.windowWidth !== undefined) body.push({ group: 0x28, elem: 0x1051, vr: 'DS', value: str(String(f.windowWidth), 'DS') })
  if (f.icon !== undefined) {
    const icon = encode(
      [
        { group: 0x28, elem: 2, vr: 'US', value: us(1) },
        { group: 0x28, elem: 4, vr: 'CS', value: str('MONOCHROME2', 'CS') },
        { group: 0x28, elem: 0x10, vr: 'US', value: us(4) },
        { group: 0x28, elem: 0x11, vr: 'US', value: us(4) },
        { group: 0x28, elem: 0x100, vr: 'US', value: us(8) },
        { group: 0x28, elem: 0x101, vr: 'US', value: us(8) },
        { group: 0x28, elem: 0x102, vr: 'US', value: us(7) },
        { group: 0x28, elem: 0x103, vr: 'US', value: us(0) },
        { group: 0x7fe0, elem: 0x10, vr: 'OB', value: Buffer.alloc(16, f.icon) },
      ],
      implicit,
    )
    body.push({ group: 0x88, elem: 0x200, vr: 'SQ', value: item(icon) })
  }
  if (f.overlayBytes) body.push({ group: 0x6000, elem: 0x3000, vr: 'OW', value: Buffer.alloc(f.overlayBytes, 0xff) })
  if (f.compressed) {
    const frag = Buffer.concat([Buffer.from([0xff, 0xd8]), pixel, Buffer.from([0xff, 0xd9])])
    const seqEnd = Buffer.alloc(8)
    seqEnd.writeUInt16LE(0xfffe, 0)
    seqEnd.writeUInt16LE(0xe0dd, 2)
    body.push({ group: 0x7fe0, elem: 0x10, vr: 'OB', undefinedLength: true, value: Buffer.concat([item(Buffer.alloc(0)), item(frag), seqEnd]) })
  } else body.push({ group: 0x7fe0, elem: 0x10, vr: bitsAllocated === 8 ? 'OB' : 'OW', value: pixel })

  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM', 'latin1'), metaAll, encode(body, implicit)])
}
