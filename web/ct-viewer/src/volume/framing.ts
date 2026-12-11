// Default zoom for NiiVue's 3D render tile so the whole volume is on screen (ANN-26).
//
// NiiVue (@niivue/niivue 1.0.0-rc.235, `pa()` in its core) uses an orthographic projection for the render tile:
// with R = `furthestFromPivot` (half the diagonal of the volume's bounding box, mm), s = `scaleMultiplier` and the
// tile aspect a = width / height, the visible half-size is m = 0.8 * R / s along the tile's shorter side and
// m * a (wide tile) or m / a (tall tile) along the longer one. At s = 1 a tall scan (whole body: about
// 500 x 300 x 1800 mm) needs a half-height of 900 mm but only gets 0.8 * 946 = 757 mm, so the head and feet are cut.
//
// The fit below solves for the largest s that keeps the volume's projected extent inside the tile, for every
// camera direction the viewer offers (A/P/L/R from the side, S/I from above/below) and for any orbit around the
// vertical axis: the horizontal half-extent is taken as half the horizontal (L-R x A-P) diagonal and the
// vertical half-extent as half the larger of the (A-P x S-I) and (L-R x A-P) diagonals.

export type Vec3 = [number, number, number]

/** Fraction of the tile the volume may fill (leaves a small border). */
export const FIT_MARGIN = 0.94
/** NiiVue's render-tile half-size factor (`p = 0.8 * furthestFromPivot`). */
const NV_RENDER_FACTOR = 0.8

export interface FitInput {
  /** bounding box of the loaded volume in world mm (NiiVue `model.extentsMin/extentsMax`) */
  extentsMin: Vec3 | ArrayLike<number>
  extentsMax: Vec3 | ArrayLike<number>
  /** NiiVue `model.furthestFromPivot`; computed from the extents when missing */
  furthestFromPivot?: number
  /** render tile size in pixels */
  width: number
  height: number
  margin?: number
}

/** `scaleMultiplier` that fits the whole volume in the render tile (1 when the input is unusable). */
export function fitScale(f: FitInput): number {
  const ext = [0, 1, 2].map((i) => Math.abs(Number(f.extentsMax[i]) - Number(f.extentsMin[i])))
  if (!ext.every((e) => Number.isFinite(e)) || !(f.width > 0) || !(f.height > 0)) return 1
  const [x, y, z] = ext
  const r = f.furthestFromPivot && f.furthestFromPivot > 0 ? f.furthestFromPivot : Math.hypot(x, y, z) / 2
  if (!(r > 0)) return 1
  const a = f.width / f.height
  const margin = f.margin ?? FIT_MARGIN
  const halfW = Math.hypot(x, y) / 2 // horizontal on screen: L-R or A-P, or a mix of both when orbiting
  // vertical on screen: S-I (and A-P) from the side; from above or below, the L-R x A-P diagonal when orbiting
  const halfH = Math.max(Math.hypot(y, z), Math.hypot(x, y)) / 2
  const sW = halfW > 0 ? (NV_RENDER_FACTOR * r * Math.max(a, 1) * margin) / halfW : Infinity
  const sH = halfH > 0 ? (NV_RENDER_FACTOR * r * Math.max(1 / a, 1) * margin) / halfH : Infinity
  const s = Math.min(sW, sH)
  return Number.isFinite(s) && s > 0 ? s : 1
}
