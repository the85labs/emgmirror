// Measurement geometry for the doctor tools (ANN-85). Pure functions, no DOM.
//
// Every point is kept in patient LPS millimetres (lib/coords.ts). A point picked on a slice comes from NiiVue's
// world (RAS mm), which for this NiiVue version is the scan's own sform (the voxel-to-world affine with its spacing
// and direction, oblique grids included), so LPS = rasToLps(world). A point picked on the 3D model comes back
// through the exact inverse of `manifest.lps_to_gltf`. Distances and angles are then plain Euclidean geometry in
// millimetres, so the scan's spacing and direction are already in the numbers.
import { indexToLps, lpsToContinuousIndex, type Grid, type Vec3 } from '../lib/coords'

export type ToolKind = 'distance' | 'angle'

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const norm = (a: Vec3) => Math.sqrt(dot(a, a))

/** Straight-line distance in mm between two LPS points. */
export function distanceMm(a: Vec3, b: Vec3): number {
  return norm(sub(a, b))
}

/** Angle in degrees at `vertex` between the rays to `a` and `c` (0..180); NaN when a ray has no length. */
export function angleDeg(a: Vec3, vertex: Vec3, c: Vec3): number {
  const u = sub(a, vertex), w = sub(c, vertex)
  const n = norm(u) * norm(w)
  if (!(n > 0)) return NaN
  return (Math.acos(Math.max(-1, Math.min(1, dot(u, w) / n))) * 180) / Math.PI
}

/** Distance in mm between two voxel positions (continuous indices) of a grid: through its spacing and direction. */
export function voxelDistanceMm(g: Grid, ijkA: Vec3, ijkB: Vec3): number {
  return distanceMm(indexToLps(g, ijkA), indexToLps(g, ijkB))
}

/** Angle in degrees at voxel `ijkV` between voxels `ijkA` and `ijkC` of a grid. */
export function voxelAngleDeg(g: Grid, ijkA: Vec3, ijkV: Vec3, ijkC: Vec3): number {
  return angleDeg(indexToLps(g, ijkA), indexToLps(g, ijkV), indexToLps(g, ijkC))
}

/** The value of a measurement from its LPS points (2 for a distance, 3 for an angle with the vertex in the middle). */
export function measureValue(kind: ToolKind, pts: Vec3[]): number {
  if (kind === 'distance') return pts.length >= 2 ? distanceMm(pts[0], pts[1]) : NaN
  return pts.length >= 3 ? angleDeg(pts[0], pts[1], pts[2]) : NaN
}

export const POINTS: Record<ToolKind, number> = { distance: 2, angle: 3 }

/** "approx. 12.3 mm" / "approx. 37.5°": every value carries "approx." (one decimal). */
export function formatValue(kind: ToolKind, v: number): string {
  if (!Number.isFinite(v)) return 'approx. –'
  return kind === 'distance' ? `approx. ${v.toFixed(1)} mm` : `approx. ${v.toFixed(1)}°`
}

/** Half the slice thickness of a grid along a world (LPS) plane normal: points this close count as "on" the plane. */
export function sliceTolerance(g: Grid | null, normalLps: Vec3): number {
  if (!g) return 1
  const n = norm(normalLps) || 1
  let t = 0
  for (let c = 0; c < 3; c++) {
    const col: Vec3 = [g.direction[c], g.direction[3 + c], g.direction[6 + c]]
    t += Math.abs(dot(col, normalLps) / n) * g.spacing[c]
  }
  return t / 2 + 1e-3
}

/** Continuous voxel index of an LPS point (re-exported for the readouts and tests). */
export const lpsToVoxel = lpsToContinuousIndex
