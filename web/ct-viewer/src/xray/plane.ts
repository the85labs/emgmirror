// Where the X-ray plane goes on the reference skeleton (ANN-67 §C). Pure maths, unit-tested in tests/xray_units.spec.ts.
//
// Axes are glTF from patient LPS: +X = patient left, +Y = superior (head), +Z = anterior.
// The plane is a unit square mapped by (uAxis * width, vAxis * height, normal); image column 0 (its left edge) sits
// at -uAxis / 2, the image top at +vAxis / 2. No size is derived from the image: the plane is scaled to the region.
import type { Side, ViewCode } from './vocab'

type Vec3 = [number, number, number]
interface Box {
  min: { x: number; y: number; z: number }
  max: { x: number; y: number; z: number }
}

export interface PlaneLayout {
  kind: 'coronal' | 'sagittal'
  center: Vec3
  uAxis: Vec3
  vAxis: Vec3
  /** points away from the body, towards the camera that looks at the plane */
  normal: Vec3
  width: number
  height: number
  /** height of the region box the plane is scaled to (plane height = 1.2 x this) */
  regionHeight: number
  /** world point just above the plane's top edge, for the "Your X-ray (original image)." label */
  labelAnchor: Vec3
  flipped: boolean
  /** true when the image's left / right direction came from PatientOrientation (lateral) or radiographic convention (AP/PA) */
  orientationFromFile: boolean
}

export const PLANE_HEIGHT_FACTOR = 1.2
/** Small regions (a wrist seen from the front) still get a readable plane. */
export const MIN_REGION_HEIGHT = 0.1

/** Views that get a plane on the body; oblique and other views are shown side by side only (C3). */
export const hasPlane = (view: ViewCode | '' | null | undefined) => view === 'AP' || view === 'PA' || view === 'LAT'

export function planeLayout(
  box: Box,
  view: ViewCode,
  side: Side | null,
  aspect: number,
  orientation: { row: string | null; column: string | null },
  flipped: boolean,
): PlaneLayout | null {
  if (!hasPlane(view)) return null
  const c: Vec3 = [(box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, (box.min.z + box.max.z) / 2]
  const regionHeight = Math.max(MIN_REGION_HEIGHT, box.max.y - box.min.y)
  const height = PLANE_HEIGHT_FACTOR * regionHeight
  const width = height * (aspect > 0 && Number.isFinite(aspect) ? aspect : 1)
  const gap = Math.max(0.02, 0.15 * regionHeight)
  let kind: PlaneLayout['kind']
  let center: Vec3
  let u: Vec3
  let normal: Vec3
  let fromFile: boolean
  if (view === 'AP' || view === 'PA') {
    // coronal, in front of the region. Radiographic display puts the patient's right on the image's left for both
    // AP and PA, so image column 0 goes to the patient's right (-X): seen from the front camera the image reads as
    // a radiograph and lines up with the skeleton (C1).
    kind = 'coronal'
    center = [c[0], c[1], box.max.z + gap]
    u = [1, 0, 0]
    normal = [0, 0, 1]
    fromFile = true
  } else {
    // lateral: a sagittal plane on the confirmed side (both sides: the patient's left, the usual lateral)
    kind = 'sagittal'
    const left = side !== 'R'
    center = [left ? box.max.x + gap : box.min.x - gap, c[1], c[2]]
    normal = [left ? 1 : -1, 0, 0]
    if (orientation.row === 'A' || orientation.row === 'P') {
      // PatientOrientation gives the direction of increasing column: put the image's right edge that way
      u = [0, 0, orientation.row === 'A' ? 1 : -1]
      fromFile = true
    } else {
      // not verified: no flip, i.e. the image reads unmirrored from the camera on that side (its right = -normal x up)
      u = [0, 0, left ? -1 : 1]
      fromFile = false
    }
  }
  if (flipped) u = [-u[0], -u[1], -u[2]]
  // image rows run head to foot unless the file says the column direction is towards the head
  const v: Vec3 = kind === 'sagittal' && orientation.column === 'H' ? [0, -1, 0] : [0, 1, 0]
  const labelAnchor: Vec3 = [center[0], center[1] + (v[1] * height) / 2 + 0.01, center[2]]
  return { kind, center, uAxis: u, vAxis: v, normal, width, height, regionHeight, labelAnchor, flipped, orientationFromFile: fromFile }
}

/**
 * C6: the image's long edge (CSS px) in "X-ray only" mode. Fit to the viewport, then zoom; the source pixels are the
 * full display PNG (never downscaled by the viewer), so at 2x the image stays sharp up to its native size.
 */
export function xrayOnlyLongEdge(nativeLong: number, viewportLong: number, zoom: number): number {
  const fit = Math.min(nativeLong, viewportLong)
  return Math.round(fit * zoom)
}

/** C6 pass rule: the source long edge is at least 2 x the viewport long edge, or the native size if that is smaller. */
export function legibleAt2x(sourceLong: number, nativeLong: number, viewportLongDevicePx: number): boolean {
  return sourceLong >= Math.min(nativeLong, 2 * viewportLongDevicePx)
}
