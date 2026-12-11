import { expect, test } from '@playwright/test'
import type { Grid, Vec3 } from '../src/lib/coords'
import { angleDeg, distanceMm, formatValue, sliceTolerance, voxelAngleDeg, voxelDistanceMm } from '../src/tools/measure'

// ANN-85: pure tests of the measurement geometry (no browser). Voxel steps go through spacing and direction
// (lib/coords indexToLps); expected values are worked out by hand from the grid.

function rot(axis: Vec3, deg: number): number[] {
  const n = Math.hypot(...axis)
  const [x, y, z] = axis.map((v) => v / n)
  const t = (deg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t), C = 1 - c
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C]
}

const ANISO: Grid = { dims: [100, 100, 40], spacing: [0.7, 1.3, 2.5], origin: [12, -40, 300], direction: [-1, 0, 0, 0, -1, 0, 0, 0, 1] }
const OBLIQUE: Grid = { ...ANISO, direction: rot([0.3, 1, 0.2], 25) }

for (const [name, g] of [['anisotropic', ANISO], ['anisotropic + oblique', OBLIQUE]] as const) {
  test(`distance through spacing and direction (${name})`, () => {
    // orthonormal direction: |D diag(s) d| = |diag(s) d|
    const d: Vec3 = [30, -12, 7]
    const expected = Math.hypot(30 * 0.7, 12 * 1.3, 7 * 2.5)
    expect(voxelDistanceMm(g, [10, 40, 5], [40, 28, 12])).toBeCloseTo(expected, 9)
    expect(voxelDistanceMm(g, [0, 0, 0], d)).toBeCloseTo(expected, 9)
    // one step along each index axis is that axis's spacing
    expect(voxelDistanceMm(g, [5, 5, 5], [6, 5, 5])).toBeCloseTo(0.7, 9)
    expect(voxelDistanceMm(g, [5, 5, 5], [5, 6, 5])).toBeCloseTo(1.3, 9)
    expect(voxelDistanceMm(g, [5, 5, 5], [5, 5, 6])).toBeCloseTo(2.5, 9)
  })

  test(`angle through spacing and direction (${name})`, () => {
    // index axes are orthogonal in space whatever the spacing: 90 degrees
    expect(voxelAngleDeg(g, [20, 10, 3], [10, 10, 3], [10, 30, 3])).toBeCloseTo(90, 9)
    // equal voxel steps on i and j are not 45 degrees when the spacing differs: atan(1.3 / 0.7)
    expect(voxelAngleDeg(g, [20, 10, 3], [10, 10, 3], [20, 20, 3])).toBeCloseTo((Math.atan(1.3 / 0.7) * 180) / Math.PI, 9)
  })
}

test('plain distance, angle and the approx. label', () => {
  expect(distanceMm([0, 0, 0], [3, 4, 12])).toBe(13)
  expect(angleDeg([1, 0, 0], [0, 0, 0], [0, 1, 0])).toBeCloseTo(90, 12)
  expect(angleDeg([1, 0, 0], [0, 0, 0], [-1, 0, 0])).toBeCloseTo(180, 12)
  expect(Number.isNaN(angleDeg([0, 0, 0], [0, 0, 0], [1, 0, 0]))).toBe(true)
  expect(formatValue('distance', 12.345)).toBe('approx. 12.3 mm')
  expect(formatValue('angle', 37.46)).toBe('approx. 37.5°')
})

test('slice tolerance is half the slice thickness along the plane normal', () => {
  expect(sliceTolerance(ANISO, [0, 0, 1])).toBeCloseTo(1.25, 2)
  expect(sliceTolerance(ANISO, [1, 0, 0])).toBeCloseTo(0.35, 2)
})
