// Shared physical position linking the 3D model, the CT slices and the 3D volume (ANN-28).
// The position is kept in patient LPS millimetres; each view converts at its own edge (see lib/coords.ts).
import { useCallback, useEffect, useMemo, useState } from 'react'
import { checkGeometry, gltfToLps, lpsToGltf, lpsToIndex, type Grid, type Vec3 } from '../lib/coords'
import { hasModel, type Manifest, type Preview } from '../lib/manifest'

export type LinkSource = 'model' | 'slices' | 'note'

export interface LinkedPoint {
  lps: Vec3
  source: LinkSource
  /** increases on every change, so the same point set twice still moves the views */
  seq: number
}

export interface LinkState {
  /** false: the link is off; `reason` says why */
  enabled: boolean
  reason?: string
  point: LinkedPoint | null
  /** the point in glTF metres, for the model marker (null without a model transform) */
  gltf: Vec3 | null
  /** voxel index in the CT grid, when the grid is known */
  voxel: { ijk: Vec3; inside: boolean } | null
  /** where the voxel grid came from: the recorded CT grid, or the header of the volume shown on the slices */
  gridSource: 'ct' | 'slices' | null
  /** a mesh surface point in glTF metres (model click) */
  fromModel: (gltf: Vec3) => void
  /** the slice crosshair in LPS mm */
  fromSlices: (lps: Vec3) => void
  /** a doctor's note or measurement (ANN-85) in LPS mm: moves the slices and the model marker there */
  fromNote: (lps: Vec3) => void
  /** grid of the volume the slices loaded, used when the result does not record the CT grid */
  setSliceGrid: (g: Grid | null) => void
  clear: () => void
}

export function useLinkedPosition(manifest: Manifest | null, preview: Preview | null): LinkState {
  const geo = useMemo(
    () =>
      checkGeometry({
        hasModel: hasModel(manifest),
        lpsToGltf: manifest ? manifest.lps_to_gltf : undefined,
        intake: manifest?.intake ?? preview?.intake ?? undefined,
        previewGrid: preview?.grid,
      }),
    [manifest, preview],
  )
  const [point, setPoint] = useState<LinkedPoint | null>(null)
  const [sliceGrid, setSliceGrid] = useState<Grid | null>(null)

  // a result whose geometry is not trustworthy drops any position already set
  useEffect(() => {
    if (!geo.ok) setPoint(null)
  }, [geo.ok])

  const fromModel = useCallback(
    (g: Vec3) => {
      if (!geo.ok || !geo.lpsToGltf) return
      const lps = gltfToLps(geo.lpsToGltf, g)
      setPoint((p) => ({ lps, source: 'model', seq: (p?.seq ?? 0) + 1 }))
    },
    [geo],
  )
  const fromSlices = useCallback(
    (lps: Vec3) => {
      if (!geo.ok) return
      setPoint((p) => ({ lps, source: 'slices', seq: (p?.seq ?? 0) + 1 }))
    },
    [geo.ok],
  )

  const fromNote = useCallback(
    (lps: Vec3) => {
      if (!geo.ok) return
      setPoint((p) => ({ lps, source: 'note', seq: (p?.seq ?? 0) + 1 }))
    },
    [geo.ok],
  )

  const clear = useCallback(() => setPoint(null), [])
  const grid = geo.grid ?? sliceGrid
  const gridSource = geo.grid ? 'ct' : sliceGrid ? 'slices' : null
  const gltf = useMemo(() => (point && geo.lpsToGltf ? lpsToGltf(geo.lpsToGltf, point.lps) : null), [point, geo])
  const voxel = useMemo(() => (point && grid ? lpsToIndex(grid, point.lps) : null), [point, grid])

  // read-only test hook (Playwright reads the shared position from here)
  useEffect(() => {
    ;(window as unknown as { __ctvLink: unknown }).__ctvLink = { enabled: geo.ok, reason: geo.reason ?? null, lps: point?.lps ?? null, source: point?.source ?? null, gltf, voxel }
  }, [geo, point, gltf, voxel])

  return { enabled: geo.ok, reason: geo.reason, point: geo.ok ? point : null, gltf, voxel, gridSource, fromModel, fromSlices, fromNote, setSliceGrid, clear }
}
