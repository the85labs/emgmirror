import * as THREE from 'three'
import type { Bone, Side, View, XrayImage } from './contract'

/**
 * ANN-67 X5 (OWNER: X5). Pure geometry for the reference-skeleton view: focus boxes, plane placement and the
 * image orientation. World = glTF metres: +X = patient left, +Y = superior, +Z = anterior.
 * No scale claims: the plane size follows the REGION (C4: height 1.2 x region height), never the image's mm.
 */

export const X_LEFT = new THREE.Vector3(1, 0, 0)
export const Y_UP = new THREE.Vector3(0, 1, 0)
export const Z_FRONT = new THREE.Vector3(0, 0, 1)

/** The part of a bone's box that a region looks at: long-bone thirds along +Y, or the acetabulum of a hip bone. */
export function focusBox(box: THREE.Box3, focus: Bone['focus'], midlineX: number): THREE.Box3 {
  const b = box.clone()
  const h = b.max.y - b.min.y
  if (focus === 'distal') b.max.y = b.min.y + h / 3
  else if (focus === 'proximal') b.min.y = b.max.y - h / 3
  else if (focus === 'acetabulum') {
    b.min.y = box.min.y + 0.15 * h
    b.max.y = box.min.y + 0.55 * h
    const cx = (box.min.x + box.max.x) / 2
    // the acetabulum is on the lateral half of the hip bone (away from the midline)
    if (cx >= midlineX) b.min.x = cx
    else b.max.x = cx
  }
  return b
}

/** Unit vector for a DICOM patient-orientation letter (first letter only: "AF" style compounds are not used). */
function letterAxis(s: string | undefined): THREE.Vector3 | null {
  switch ((s ?? '').trim().toUpperCase()[0]) {
    case 'L': return new THREE.Vector3(1, 0, 0)
    case 'R': return new THREE.Vector3(-1, 0, 0)
    case 'A': return new THREE.Vector3(0, 0, 1)
    case 'P': return new THREE.Vector3(0, 0, -1)
    case 'H': return new THREE.Vector3(0, 1, 0)
    case 'F': return new THREE.Vector3(0, -1, 0)
    default: return null
  }
}

export type PlaneKind = 'coronal' | 'sagittal'

export interface PlaneFrame {
  kind: PlaneKind
  /** outward normal: the side the image faces */
  normal: THREE.Vector3
  /** image left -> right, with u x v = normal */
  u: THREE.Vector3
  /** image bottom -> top */
  v: THREE.Vector3
  /** show the image mirrored so its anatomy lines up with the body (from PatientOrientation) */
  mirrored: boolean
  /** PatientOrientation was present and consistent with this plane */
  verified: boolean
}

/** Which plane, if any, a view gets on the body (C1-C3). */
export function planeKind(view: View, placement: 'on_body' | 'side_by_side'): PlaneKind | null {
  if (placement !== 'on_body') return null
  if (view === 'AP' || view === 'PA') return 'coronal'
  if (view === 'LAT') return 'sagittal'
  return null // OBL / OTHER: side by side only (C3)
}

/** Lateral side as a world direction: patient left = +X. Midline / both = +X (a left lateral, by convention). */
export function sideDir(side: Side | null): THREE.Vector3 {
  return side === 'R' ? new THREE.Vector3(-1, 0, 0) : new THREE.Vector3(1, 0, 0)
}

/**
 * The plane's frame. AP/PA: coronal, facing the front camera, in radiographic orientation (image left = patient
 * right). LAT: sagittal on the confirmed side, facing outward. With PatientOrientation the image is mirrored when
 * needed so that its row direction matches the body; without it the default is unmirrored and unverified (C2).
 */
export function planeFrame(kind: PlaneKind, side: Side | null, orientation: XrayImage['patient_orientation']): PlaneFrame {
  const normal = kind === 'coronal' ? Z_FRONT.clone() : sideDir(side)
  const v = Y_UP.clone()
  const u = new THREE.Vector3().crossVectors(v, normal).normalize() // u x v = normal
  let mirrored = false
  let verified = false
  const row = letterAxis(orientation?.[0])
  const col = letterAxis(orientation?.[1])
  if (row && col && Math.abs(row.dot(normal)) < 1e-6 && Math.abs(col.dot(normal)) < 1e-6 && Math.abs(row.dot(col)) < 1e-6) {
    const up = col.clone().negate() // columns run top -> bottom, so image "up" is the opposite of the column direction
    if (Math.abs(up.dot(v)) > 0.5) {
      // rows along the frame's u: as is; against it: mirrored (the image is shown flipped so the anatomy lines up)
      mirrored = row.dot(u) < 0
      // an image stored upside down is not rotated here; it stays "not verified"
      verified = up.dot(v) > 0
    }
  }
  return { kind, normal, u, v, mirrored, verified }
}

/** Display aspect (width / height) of the image, honouring non-square pixels when the spacing is known. */
export function imageAspect(img: XrayImage): number {
  const { rows, columns } = img.dimensions
  const sp = img.aspect?.pixel_spacing_mm
  // DICOM PixelSpacing = [row spacing (vertical), column spacing (horizontal)]
  const sx = sp ? sp[1] : 1
  const sy = sp ? sp[0] : 1
  return (columns * sx) / Math.max(1e-6, rows * sy)
}

export interface PlanePlacement {
  center: THREE.Vector3
  width: number
  height: number
  frame: PlaneFrame
}

/**
 * Place the plane next to the region: 1.2 x the region's height (C4), the image's aspect, just outside every bone
 * it covers (in front for AP/PA, outside the confirmed side for LAT).
 */
export function placePlane(focus: THREE.Box3, frame: PlaneFrame, aspect: number, boxes: THREE.Box3[]): PlanePlacement {
  const size = focus.getSize(new THREE.Vector3())
  const centre = focus.getCenter(new THREE.Vector3())
  const height = Math.max(0.02, size.y * 1.2)
  const width = height * aspect
  const gap = Math.max(0.03, size.y * 0.25)
  const n = frame.normal
  const across = frame.u // horizontal extent direction
  const lo = (v: THREE.Vector3) => v.dot(across) - width / 2
  const hi = (v: THREE.Vector3) => v.dot(across) + width / 2
  const c0 = lo(centre), c1 = hi(centre)
  const y0 = centre.y - height / 2, y1 = centre.y + height / 2
  // furthest bone surface along the normal among the bones behind the plane's footprint
  let reach = extremeAlong(focus, n)
  for (const b of boxes) {
    if (b.max.y < y0 || b.min.y > y1) continue
    const a0 = Math.min(b.min.dot(across), b.max.dot(across)), a1 = Math.max(b.min.dot(across), b.max.dot(across))
    if (a1 < c0 || a0 > c1) continue
    reach = Math.max(reach, extremeAlong(b, n))
  }
  const along = centre.dot(n)
  const center = centre.clone().addScaledVector(n, reach - along + gap)
  return { center, width, height, frame }
}

/** max over the box of p . n (n axis-aligned unit vector or any unit vector) */
function extremeAlong(b: THREE.Box3, n: THREE.Vector3): number {
  return (n.x >= 0 ? b.max.x : b.min.x) * n.x + (n.y >= 0 ? b.max.y : b.min.y) * n.y + (n.z >= 0 ? b.max.z : b.min.z) * n.z
}

/** World box of the plane (for camera framing). */
export function planeBox(p: PlanePlacement): THREE.Box3 {
  const b = new THREE.Box3()
  for (const sx of [-0.5, 0.5]) for (const sy of [-0.5, 0.5])
    b.expandByPoint(p.center.clone().addScaledVector(p.frame.u, sx * p.width).addScaledVector(p.frame.v, sy * p.height))
  return b
}

/** World point of image coordinate (u right, t DOWN from the top; both 0..1), honouring the mirror. */
export function planePoint(p: PlanePlacement, u: number, t: number, mirrored: boolean): THREE.Vector3 {
  const x = (mirrored ? 1 - u : u) - 0.5
  const y = 0.5 - t
  return p.center.clone().addScaledVector(p.frame.u, x * p.width).addScaledVector(p.frame.v, y * p.height)
}

/**
 * A surface point of a bone that faces `dir` (the camera side): the vertex furthest along `dir` inside `within`.
 * Used for the pixel probes (B2/B3/B5): it is on the visible side of the bone, unlike a box centre.
 */
export function frontVertex(mesh: THREE.Mesh, within: THREE.Box3, dir: THREE.Vector3): THREE.Vector3 | null {
  const pos = (mesh.geometry as THREE.BufferGeometry).attributes.position as THREE.BufferAttribute
  const p = new THREE.Vector3()
  const box = within.clone().expandByScalar(1e-4)
  let best: THREE.Vector3 | null = null
  let bestD = -Infinity
  const step = Math.max(1, Math.floor(pos.count / 20000))
  for (let i = 0; i < pos.count; i += step) {
    p.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld)
    if (!box.containsPoint(p)) continue
    const d = p.dot(dir)
    if (d > bestD) {
      bestD = d
      best = p.clone()
    }
  }
  return best
}

/** "femur_left" <-> "femur_right"; null for midline ids. */
export function mirrorId(id: string): string | null {
  if (id.endsWith('_left')) return id.slice(0, -5) + '_right'
  if (id.endsWith('_right')) return id.slice(0, -6) + '_left'
  return null
}
