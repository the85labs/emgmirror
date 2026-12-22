import { useEffect, useRef, useState } from 'react'
import NiiVue from '@niivue/niivue/webgl2'
import { VOLUME_PRESETS, type VolumePresetName } from '../lib/windows'
import type { ViewPreset } from '../model/ModelView'
import { lpsToRas, rasToLps, type Vec3 } from '../lib/coords'
import type { ViewAdapter } from '../tools/overlay'
import { fitScale } from './framing'
import { mark } from '../lib/timings'

// Direct volume rendering of the scan itself (no segmentation): NiiVue's 3D render tile.

const RENDER = 4 // NiiVue SLICE_TYPE.RENDER

/** NiiVue render camera angles for each patient view. */
const CAMERA: Record<ViewPreset, { azimuth: number; elevation: number }> = {
  anterior: { azimuth: 180, elevation: 0 },
  posterior: { azimuth: 0, elevation: 0 },
  left: { azimuth: 90, elevation: 0 },
  right: { azimuth: 270, elevation: 0 },
  superior: { azimuth: 180, elevation: 90 },
  inferior: { azimuth: 180, elevation: -90 },
}

// Opacity ramps from 0 at the bottom of the window; colours stay near-neutral so the render does not suggest tissue labels.
const COLORMAPS = {
  ctv_bone: { R: [0, 160, 236, 255], G: [0, 145, 226, 252], B: [0, 120, 205, 244], A: [0, 70, 170, 235], I: [0, 20, 110, 255] },
  ctv_soft: { R: [0, 196, 226, 255], G: [0, 128, 172, 245], B: [0, 108, 150, 235], A: [0, 6, 28, 120], I: [0, 50, 150, 255] },
  // metal / hardware: cool light grey, opaque soon after the 2000 HU start so thin screws and wires stay visible
  ctv_metal: { R: [0, 170, 220, 250], G: [0, 178, 228, 252], B: [0, 190, 236, 255], A: [0, 120, 215, 250], I: [0, 12, 90, 255] },
}

type FrameNv = NiiVue & {
  model: { extentsMin: ArrayLike<number>; extentsMax: ArrayLike<number>; furthestFromPivot: number }
  getScreenTiles?: () => readonly { axCorSag: number; leftTopWidthHeight?: number[] }[]
  mmToRenderCanvas?: (mm: [number, number, number]) => [number, number] | null
}

/** The render tile in canvas backing-store pixels (the whole canvas before the first draw). */
function renderTile(nv: FrameNv, canvas: HTMLCanvasElement): [number, number, number, number] {
  const t = nv.getScreenTiles?.().find((x) => x.axCorSag === RENDER && x.leftTopWidthHeight)?.leftTopWidthHeight
  if (t && t[2] > 0 && t[3] > 0) return [t[0], t[1], t[2], t[3]]
  return [0, 0, canvas.width || canvas.clientWidth, canvas.height || canvas.clientHeight]
}

/** Zoom that fits the whole volume in the render tile, for every view direction (see framing.ts). */
function fitFor(nv: FrameNv, canvas: HTMLCanvasElement): number {
  const [, , width, height] = renderTile(nv, canvas)
  const m = nv.model
  return fitScale({ extentsMin: m.extentsMin, extentsMax: m.extentsMax, furthestFromPivot: m.furthestFromPivot, width, height })
}

export interface VolumeClip {
  on: boolean
  /** -1..1 through the volume; 0 cuts through the centre */
  depth: number
  azimuth: number
  elevation: number
}

export interface VolumeViewProps {
  url: string
  /** DW-2 progressive loading: a small copy of the same volume (`ct_small`) rendered first, while `url` loads */
  smallUrl?: string | null
  /** HU presets apply only to CT; other modalities are shown in grey */
  ct: boolean
  /** non-CT only: initial display range from the result's window hints (otherwise the data range) */
  range?: { low: number; high: number } | null
  preset: VolumePresetName
  clip: VolumeClip
  view: { name: ViewPreset; seq: number }
  zoomSeq: { factor: number; seq: number }
  dark: boolean
  /** linked position (ANN-28) in LPS mm: shown as NiiVue's 3D crosshair in the render, hidden when null */
  markerLps?: Vec3 | null
  onStatus: (s: { loading: boolean; error?: string; ms?: number; stage?: 'small' | 'full' }) => void
  /** doctor tools (ANN-85): point picking on the render, projection, capture and the camera for bookmarks */
  apiRef?: React.MutableRefObject<VolumeApi | null>
}

export interface VolumeApi extends ViewAdapter {
  getCamera(): { azimuth: number; elevation: number; scale: number }
  setCamera(c: { azimuth: number; elevation: number; scale: number }): void
}

function presetOf(name: VolumePresetName) {
  const p = VOLUME_PRESETS.find((x) => x.name === name)!
  return { colormap: p.colormap, calMin: p.centre - p.width / 2, calMax: p.centre + p.width / 2 }
}

export default function VolumeView(p: VolumeViewProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const nvRef = useRef<NiiVue | null>(null)
  const [ready, setReady] = useState(false)
  /** bumped when the full volume replaces the small one, so display settings are applied to it again */
  const [swap, setSwap] = useState(0)
  /** the zoom last applied by the fit; the view is re-fitted on resize only while the zoom is still this value */
  const fitRef = useRef(1)
  const propsRef = useRef(p)
  propsRef.current = p

  useEffect(() => {
    let cancelled = false
    setReady(false)
    const nv = new NiiVue({
      backgroundColor: [0, 0, 0, 1],
      isColorbarVisible: false,
      isOrientCubeVisible: true,
      isOrientationTextVisible: false,
      is3DCrosshairVisible: false,
      isDragDropEnabled: false,
      isLegendVisible: false,
    } as never)
    nvRef.current = nv
    const t0 = performance.now()
    p.onStatus({ loading: true })
    const small = p.smallUrl && p.smallUrl !== p.url ? p.smallUrl : null
    const volOf = (url: string) =>
      p.ct
        ? { url, name: 'ct.nii.gz', ...presetOf(propsRef.current.preset) }
        : { url, name: 'volume.nii.gz', colormap: 'gray', ...(propsRef.current.range ? { calMin: propsRef.current.range.low, calMax: propsRef.current.range.high } : {}) }
    const afterFrame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    ;(async () => {
      try {
        await nv.attachToCanvas(canvas.current!)
        for (const [name, cm] of Object.entries(COLORMAPS)) nv.addColormap(name, cm)
        await nv.loadVolumes([volOf(small ?? p.url)] as never)
        if (cancelled) return
        nv.isLegendVisible = false
        nv.sliceType = RENDER
        nv.volumeIllumination = 0.6
        nv.volumeGradientOpacity = 0.25
        nv.isClipPlaneCutaway = false
        nv.clipPlaneColor = [0, 0, 0, 0]
        const cam = CAMERA[p.view.name]
        nv.azimuth = cam.azimuth
        nv.elevation = cam.elevation
        applyFit(nv)
        if (propsRef.current.apiRef) propsRef.current.apiRef.current = volumeApi(nv as FrameNv, canvas.current!)
        setReady(true)
        await afterFrame()
        if (cancelled) return
        mark('firstVolumeFrame')
        if (!small) mark('fullVolumeFrame')
        p.onStatus({ loading: false, ms: performance.now() - t0, stage: small ? 'small' : 'full' })
        if (small) {
          // the full-resolution volume loads as an overlay under the small one's render, then takes its place:
          // the view never goes blank and keeps the camera, zoom and cut
          await nv.addVolume(volOf(p.url) as never)
          if (cancelled) return
          await nv.removeVolume(0)
          if (cancelled) return
          setSwap((n) => n + 1)
          await afterFrame()
          if (cancelled) return
          mark('fullVolumeFrame')
          p.onStatus({ loading: false, ms: performance.now() - t0, stage: 'full' })
        }
      } catch (err) {
        p.onStatus({ loading: false, error: `Could not load the 3D volume: ${(err as Error)?.message ?? err}` })
      }
    })()
    return () => {
      cancelled = true
      if (propsRef.current.apiRef) propsRef.current.apiRef.current = null
      nv.destroy()
      nvRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.url, p.smallUrl, p.ct])

  /** Default framing: the whole volume on screen, centred. */
  function applyFit(nv: NiiVue) {
    const c = canvas.current
    if (!c) return
    const s = fitFor(nv as FrameNv, c)
    fitRef.current = s
    nv.scaleMultiplier = s
    nv.renderPan = [0, 0] as never
  }

  // the tile size is final only after layout and the first draw, and changes with the window: refit while the
  // user has not zoomed (NiiVue's own wheel/pinch zoom changes scaleMultiplier too)
  useEffect(() => {
    const nv = nvRef.current
    const c = canvas.current
    if (!nv || !ready || !c) return
    let raf = 0
    const refit = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        if (nvRef.current !== nv) return
        if (Math.abs(nv.scaleMultiplier - fitRef.current) < 1e-6) applyFit(nv)
      })
    }
    refit()
    const ro = new ResizeObserver(refit)
    ro.observe(c)
    // read-only test hook (ANN-26): the current zoom, the fitted zoom and where the volume's bounding-box corners
    // land in the render tile (canvas backing-store pixels)
    ;(window as unknown as { __ctvVolumeFrame?: unknown }).__ctvVolumeFrame = () => {
      const f = nv as FrameNv
      const [l, t, w, h] = renderTile(f, c)
      const lo = f.model.extentsMin, hi = f.model.extentsMax
      const corners: ([number, number] | null)[] = []
      for (let i = 0; i < 8; i++) corners.push(f.mmToRenderCanvas?.([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]) ?? null)
      return {
        scale: nv.scaleMultiplier,
        fit: fitRef.current,
        tile: [l, t, w, h],
        extentsMm: [Array.from(lo), Array.from(hi)],
        corners,
        azimuth: nv.azimuth,
        elevation: nv.elevation,
        calMin: (nv.volumes[0] as unknown as { calMin: number }).calMin,
        calMax: (nv.volumes[0] as unknown as { calMax: number }).calMax,
        colormap: (nv.volumes[0] as unknown as { colormap: string }).colormap,
      }
    }
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      ;(window as unknown as { __ctvVolumeFrame?: unknown }).__ctvVolumeFrame = undefined
    }
  }, [ready])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready || !p.ct) return
    void nv.setVolume(0, presetOf(p.preset))
  }, [p.preset, p.ct, ready, swap])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready || p.ct || !p.range) return
    void nv.setVolume(0, { calMin: p.range.low, calMax: p.range.high })
  }, [p.range?.low, p.range?.high, p.ct, ready, swap])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready) return
    // a depth beyond the volume switches the plane off
    nv.setClipPlane(p.clip.on ? [p.clip.depth, p.clip.azimuth, p.clip.elevation] : [2, 0, 0])
  }, [p.clip, ready, swap])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready || p.view.seq === 0) return
    const cam = CAMERA[p.view.name]
    nv.azimuth = cam.azimuth
    nv.elevation = cam.elevation
  }, [p.view, ready])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready || p.zoomSeq.seq === 0) return
    if (p.zoomSeq.factor === 0) applyFit(nv)
    else nv.scaleMultiplier = Math.min(8 * fitRef.current, Math.max(0.5 * fitRef.current, nv.scaleMultiplier * p.zoomSeq.factor))
  }, [p.zoomSeq, ready])

  const mk = p.markerLps
  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready) return
    if (mk) {
      // NiiVue world space is RAS mm; its render tile draws the crosshair as three 3D lines through the point
      nv.crosshairColor = [0.1, 0.83, 1, 1] as never
      nv.crosshairWidth = 2
      nv.setCrosshairPos(lpsToRas(mk))
    }
    // read-only test hook: the render crosshair in LPS mm, or null when hidden
    ;(window as unknown as { __ctvVolumeCrosshair?: unknown }).__ctvVolumeCrosshair = mk ? lpsToRas(nv.getCrosshairPos()) : null
    nv.is3DCrosshairVisible = !!mk
  }, [mk, ready, swap])

  useEffect(() => {
    const nv = nvRef.current
    if (!nv || !ready) return
    nv.backgroundColor = p.dark ? [0.04, 0.045, 0.055, 1] : [0.08, 0.085, 0.1, 1]
  }, [p.dark, ready])

  return <canvas ref={canvas} className="slice-canvas" data-testid="volume-render" aria-hidden="true" />
}

/** The doctor tools' view of the 3D volume (ANN-85): a tap depth-picks the first drawn voxel under it. */
function volumeApi(nv: FrameNv, canvas: HTMLCanvasElement): VolumeApi {
  const anv = nv as unknown as {
    clientToCanvas(x: number, y: number): [number, number] | null
    pickAt(x: number, y: number): Promise<[number, number, number] | null>
    mm2renderNDC(mm: [number, number, number]): [number, number] | null
    getCanvasImage(): ImageData | null
  }
  return {
    canvas: () => canvas,
    async pick(clientX, clientY) {
      const c = anv.clientToCanvas(clientX, clientY)
      if (!c) return null
      const mm = await anv.pickAt(c[0], c[1])
      return mm ? { lps: rasToLps([mm[0], mm[1], mm[2]]) } : null
    },
    project(points) {
      const [l, t, w, h] = renderTile(nv, canvas)
      const s = canvas.clientWidth > 0 ? canvas.width / canvas.clientWidth : 1
      const out = []
      for (const p of points) {
        const ndc = anv.mm2renderNDC(lpsToRas(p))
        if (!ndc) return []
        out.push({ x: (l + (ndc[0] + 1) * 0.5 * w) / s, y: (t + (1 - ndc[1]) * 0.5 * h) / s })
      }
      return [out]
    },
    capture: () => anv.getCanvasImage(),
    getCamera: () => ({ azimuth: nv.azimuth, elevation: nv.elevation, scale: nv.scaleMultiplier }),
    setCamera(c) {
      nv.azimuth = c.azimuth
      nv.elevation = c.elevation
      nv.scaleMultiplier = c.scale
    },
  }
}
