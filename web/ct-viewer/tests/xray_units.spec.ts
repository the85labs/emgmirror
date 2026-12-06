import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { XRAY_COPY, XRAY_NOTICE_COPY } from '../src/ui/copy'
import { legibleAt2x, MIN_REGION_HEIGHT, planeLayout, xrayOnlyLongEdge } from '../src/xray/plane'
import { prefill } from '../src/xray/XrayConfirm'
import { SIDES, Vocabulary } from '../src/xray/vocab'
import { py, resolveAll, ROOT, serverBones, VOCAB, VOCAB_PATH, VOCABULARY } from './xray_helpers'

const V = new Vocabulary(VOCABULARY)
const REGIONS = V.regions

// ANN-67 unit tests (no browser): one vocabulary for server and viewer, the bones rule, plane maths, C6, copy.

test('one source of truth: the viewer reads the vocabulary from the server and keeps no copy of it', () => {
  // no vocabulary file (or an import of one) anywhere in the viewer source
  const src = path.join(import.meta.dirname, '..', 'src')
  const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).map((f) => path.join(src, f)).filter((f) => fs.statSync(f).isFile())
  expect(files.filter((f) => /regions.*\.json$/i.test(f)), 'no region vocabulary JSON in web/ct-viewer/src').toEqual([])
  for (const f of files.filter((x) => /\.(ts|tsx)$/.test(x))) expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/import[^\n]*xray_regions/)
  // the payload is built from src/emgmirror/ctapp/xray_regions.json: same regions, names and sides, same order
  const file = JSON.parse(fs.readFileSync(VOCAB_PATH, 'utf8')) as { regions: { id: string; display: string; laterality: string }[] }
  expect(REGIONS.map((r) => [r.id, r.name, r.laterality])).toEqual(file.regions.map((r) => [r.id, r.display, r.laterality]))
  expect(REGIONS).toHaveLength(13)
  expect(VOCAB.regions).toBe(VOCABULARY.regions)
})

test('focus and context bones from the payload match the vocabulary file', () => {
  const [focus, context] = py<[Record<string, Record<string, string>>, Record<string, string[]>]>(
    'import json\nfrom emgmirror.ctapp import xray_regions as x\nr = x.regions()\nprint(json.dumps([{k: {b["id"]: b["focus"] for b in v["reference_bones"] if isinstance(b, dict) and "focus" in b} for k, v in r.items()}, {k: [b["id"] for b in v["reference_bones"] if isinstance(b, dict) and b.get("dimmed")] for k, v in r.items()}]))',
    null,
  )
  for (const r of REGIONS) {
    expect(V.contextBones(r.id), r.id).toEqual(context[r.id])
    const side = r.laterality === 'required' ? 'L' : null
    const want = Object.fromEntries(Object.entries(focus[r.id]).map(([k, f]) => [k.replaceAll('{s}', 'left'), f]))
    expect(V.focusOf(r.id, side), r.id).toEqual(want)
  }
  expect(V.focusOf('knee', 'B')).toMatchObject({ femur_left: 'distal', femur_right: 'distal' })
})

test('bones() matches the server for every region and side; no default side', () => {
  const pairs: [string, string | null][] = REGIONS.flatMap<[string, string | null]>((r) => (r.laterality === 'required' ? SIDES.map((s) => [r.id, s] as [string, string]) : [[r.id, null] as [string, null]]))
  const server = serverBones(pairs)
  pairs.forEach(([r, s], i) => expect([...V.accentBones(r, s as never)].sort(), `${r} ${s}`).toEqual(server[i]))
  expect(V.bones('spine_lumbar', null)).toContain('vertebra_l6')
  expect(() => V.bones('knee', null)).toThrow()
  expect(V.needsSide('knee')).toBe(true)
  expect(V.needsSide('chest')).toBe(false)
})

test('prefill: only tag values fill the form; free text and photos never do', () => {
  const [tags, text, unknownSide, conflict] = resolveAll([
    { BodyPartExamined: 'KNEE', ViewPosition: 'LL', ImageLaterality: 'R' },
    { SeriesDescription: 'KNEE LAT RT' },
    { BodyPartExamined: 'KNEE', ImageLaterality: 'U' },
    { BodyPartExamined: 'WRIST', ImageLaterality: 'L', Laterality: 'R' },
  ]) as never[]
  expect(prefill(V, tags, false)).toEqual({ region: 'knee', view: 'LAT', side: 'R' })
  expect(prefill(V, tags, true)).toEqual({ region: '', view: '', side: '' })
  expect(prefill(V, text, false)).toEqual({ region: '', view: '', side: '' })
  expect(prefill(V, unknownSide, false)).toEqual({ region: 'knee', view: '', side: '' })
  expect(prefill(V, conflict, false)).toEqual({ region: 'wrist', view: '', side: '' })
})

const box = { min: { x: 0, y: 0.4, z: -0.2 }, max: { x: 0.2, y: 0.7, z: -0.1 } }
const none = { row: null, column: null }

test('plane: AP/PA coronal in radiographic orientation, 1.2 x region height, aspect kept', () => {
  for (const view of ['AP', 'PA'] as const) {
    const p = planeLayout(box, view, 'L', 0.75, none, false)!
    expect(p.kind).toBe('coronal')
    expect(p.uAxis).toEqual([1, 0, 0]) // image column 0 at the patient's right (-X)
    expect(p.center[2]).toBeGreaterThan(box.max.z)
    expect(p.height).toBeCloseTo(1.2 * 0.3, 9)
    expect(p.width / p.height).toBeCloseTo(0.75, 9)
  }
  expect(planeLayout({ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0.01, z: 1 } }, 'AP', null, 1, none, false)!.regionHeight).toBe(MIN_REGION_HEIGHT)
  expect(planeLayout(box, 'OBL', 'L', 1, none, false)).toBeNull()
  expect(planeLayout(box, 'OTHER', 'L', 1, none, false)).toBeNull()
})

test('plane: lateral on the confirmed side; PatientOrientation decides, else unflipped; Flip mirrors', () => {
  const left = planeLayout(box, 'LAT', 'L', 1, none, false)!
  const right = planeLayout(box, 'LAT', 'R', 1, none, false)!
  expect(left.center[0]).toBeGreaterThan(box.max.x)
  expect(right.center[0]).toBeLessThan(box.min.x)
  expect(left.orientationFromFile).toBe(false)
  expect(left.uAxis).toEqual([0, 0, -1])
  expect(right.uAxis).toEqual([0, 0, 1])
  expect(planeLayout(box, 'LAT', 'L', 1, { row: 'A', column: 'F' }, false)!.uAxis).toEqual([0, 0, 1])
  expect(planeLayout(box, 'LAT', 'L', 1, { row: 'P', column: 'F' }, false)!.uAxis).toEqual([0, 0, -1])
  expect(planeLayout(box, 'LAT', 'L', 1, none, true)!.uAxis).toEqual([-0, -0, 1])
})

test('C6: X-ray only is legible at 2x on the reference devices', () => {
  // desktop Chrome 1920x1080 @1x; mid-range Android 412x915 CSS px @2.625
  const devices = [{ long: 1920, dpr: 1 }, { long: 915, dpr: 2.625 }]
  for (const native of [4096, 2048, 600]) {
    for (const d of devices) {
      // the viewer shows the full display PNG: its source long edge is the native size
      expect(legibleAt2x(native, native, d.long * d.dpr)).toBe(true)
      expect(xrayOnlyLongEdge(native, d.long, 2)).toBe(2 * Math.min(native, d.long))
    }
  }
  expect(legibleAt2x(1000, 4096, 1920)).toBe(false) // a downscaled copy would fail
})

test('X-ray copy: only the badge and sub-line say "your bones"; E-states are exact', () => {
  const strings = Object.entries(XRAY_COPY).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : Array.isArray(v) ? v.map((s) => [k, s]) : []))
  for (const [k, v] of strings) if (/your bones/i.test(v)) expect(['badge', 'subline']).toContain(k)
  for (const [k, v] of strings) if (/female/i.test(v)) expect(k).toBe('aboutModel')
  expect(XRAY_COPY.e4SideConflict('Left', 'Right')).toBe('The file says Left, but you chose Right. Which is correct?')
})

test('E-state copy: the viewer strings equal the server messages word for word (intake.py)', () => {
  const server = py<Record<string, string | string[]>>(
    'import json\nfrom emgmirror.ctapp import intake as i\nprint(json.dumps({k: getattr(i, k) for k in ["XRAY_UNREADABLE", "XRAY_VOLUME_SLICE", "XRAY_MULTIPLE", "XRAY_NO_IMAGE", "XRAY_HEIC", "XRAY_BURNED_IN_WARNING", "XRAY_FOR_PROCESSING_WARNING", "XRAY_MULTIFRAME_WARNING", "XRAY_NOTICES"]}))',
    null,
  )
  expect(XRAY_COPY.e8Undecodable).toBe(server.XRAY_UNREADABLE)
  expect(XRAY_COPY.e5Volume).toBe(server.XRAY_VOLUME_SLICE)
  expect(XRAY_COPY.e11MultiUpload).toBe(server.XRAY_MULTIPLE)
  expect(XRAY_COPY.noImage).toBe(server.XRAY_NO_IMAGE)
  expect(XRAY_COPY.heic).toBe(server.XRAY_HEIC)
  expect(XRAY_COPY.e10BurnedIn).toBe(server.XRAY_BURNED_IN_WARNING)
  expect(XRAY_COPY.e7ForProcessing).toBe(server.XRAY_FOR_PROCESSING_WARNING)
  expect(XRAY_COPY.e6Multiframe).toBe(server.XRAY_MULTIFRAME_WARNING)
  // every general notice code the server can send has copy (orientation_missing / side_conflict are shown in place)
  for (const code of server.XRAY_NOTICES as string[]) if (!['orientation_missing', 'side_conflict'].includes(code)) expect(XRAY_NOTICE_COPY[code], code).toBeTruthy()
  // the exact strings of the story (D1, D2, D3, D6, F1, E1-E3, P1, P4)
  expect(XRAY_COPY.badge).toBe('Reference anatomy, not your bones.')
  expect(XRAY_COPY.subline).toBe('This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show your bones, their shape, size or any injury.')
  expect(XRAY_COPY.planeLabel).toBe('Your X-ray (original image).')
  expect(XRAY_COPY.adultNote).toBe("The reference skeleton is an adult. Children's bones look different on X-rays.")
  expect(XRAY_COPY.elbowNote).toBe("The reference model's elbow joint is incomplete. The highlighted area is approximate.")
  expect(XRAY_COPY.e1UnknownRegion).toBe("We couldn't tell which part of the body this X-ray shows. Please choose it.")
  expect(XRAY_COPY.e2OutOfMvp).toBe("We can't place this type of X-ray on the 3D body yet. You can still view the image.")
  expect(XRAY_COPY.e3SideMissing).toBe('Which side is this X-ray of?')
  expect(XRAY_COPY.e9PhonePhoto).toBe('Photos of X-ray films can be distorted.')
  expect(XRAY_COPY.photoOrientation).toBe('Orientation not checked. If left and right look swapped, tap Flip.')
  expect(XRAY_COPY.flipImage).toBe('Flip image')
  expect(XRAY_COPY.orientationNotVerified).toBe('Orientation not verified')
})

test('D5: the X-ray copy lint passes on the viewer (scripts/lint_xray_copy.py)', () => {
  const out = execFileSync(process.env.CTAPP_PYTHON || 'python3', [path.join(ROOT, 'scripts', 'lint_xray_copy.py'), '--root', ROOT], { encoding: 'utf8' })
  expect(out).toMatch(/no banned words\.$/m)
  expect(out).not.toContain('no XRAY_COPY object yet')
})
