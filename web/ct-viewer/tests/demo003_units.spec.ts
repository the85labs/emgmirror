import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeGreyPng, rgbaToGrey } from '../src/lib/png'
import { ROOT } from './xray_helpers'

// Demo 003: the greyscale PNG a large phone photo is sent as (src/lib/png.ts), read back by the server's own decoder
// (Pillow), pixel for pixel. Synthetic pixels only.

const PY = process.env.CTAPP_PYTHON || 'python3'

function pillow(code: string, file: string): unknown {
  return JSON.parse(execFileSync(PY, ['-c', code, file], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.join(ROOT, 'src') } }))
}

test('encodeGreyPng: Pillow reads back the exact pixels, as an 8-bit greyscale PNG with no metadata chunks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'demo003-png-'))
  try {
    for (const [W, H] of [
      [1, 1],
      [37, 23],
      [256, 130],
    ]) {
      const grey = new Uint8Array(W * H)
      let s = 12345
      for (let i = 0; i < grey.length; i++) {
        s = (s * 1103515245 + 12345) & 0x7fffffff
        // gradients, flat areas and noise, so every row filter gets used
        const x = i % W
        const y = Math.floor(i / W)
        grey[i] = y % 3 === 0 ? (x * 7) & 0xff : y % 3 === 1 ? 200 : s & 0xff
      }
      const file = path.join(tmp, `g${W}x${H}.png`)
      fs.writeFileSync(file, encodeGreyPng(grey, W, H))
      const got = pillow(
        `import json, sys
import numpy as np
from PIL import Image
im = Image.open(sys.argv[1]); im.load()
print(json.dumps({"mode": im.mode, "size": im.size, "info": sorted(im.info), "px": np.asarray(im).ravel().tolist()}))`,
        file,
      ) as { mode: string; size: number[]; info: string[]; px: number[] }
      expect(got.mode).toBe('L')
      expect(got.size).toEqual([W, H])
      expect(got.info).toEqual([]) // no text, EXIF, ICC or gamma chunks
      expect(got.px).toEqual(Array.from(grey))
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('rgbaToGrey uses the same luma as the server (Pillow convert("L")) to within one level', () => {
  const W = 64
  const H = 4
  const rgba = new Uint8Array(W * H * 4)
  for (let i = 0; i < W * H; i++) rgba.set([(i * 37) & 0xff, (i * 91) & 0xff, (i * 53) & 0xff, 255], i * 4)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'demo003-rgb-'))
  try {
    const file = path.join(tmp, 'rgb.bin')
    fs.writeFileSync(file, rgba)
    const server = pillow(
      `import json, sys
import numpy as np
from PIL import Image
im = Image.frombytes("RGBA", (${W}, ${H}), open(sys.argv[1], "rb").read()).convert("L")
print(json.dumps(np.asarray(im).ravel().tolist()))`,
      file,
    ) as number[]
    const mine = Array.from(rgbaToGrey(rgba, W, H))
    mine.forEach((v, i) => expect(Math.abs(v - server[i])).toBeLessThanOrEqual(1))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
