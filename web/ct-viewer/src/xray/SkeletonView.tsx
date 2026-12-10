import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { join, normalise, type Manifest, type Structure } from '../lib/manifest'
import { TEST_HOOKS, exposeTestHook } from '../lib/testHooks'
import type { ModelEngine, XrayPlaneSpec } from '../model/engine'
import type { FocusRequest, StructureState } from '../model/ModelView'
import { DEFAULT_CLIP } from '../model/clip'
import { XRAY_COPY } from './copy'
import { PlaneCaption } from './XrayLabels'
import type { XrayDebug, XrayImage, XrayReferenceManifest } from './contract'
import {
  Y_UP,
  Z_FRONT,
  focusBox,
  frontVertex,
  imageAspect,
  mirrorId,
  placePlane,
  planeBox,
  planeFrame,
  planeKind,
  planePoint,
  sideDir,
  type PlanePlacement,
} from './skeletonGeometry'
import './skeleton.css'

const ModelView = lazy(() => import('../model/ModelView'))

export type XrayMode = 'on_body' | 'side_by_side' | 'xray_only'
export type CameraView = 'region' | 'front' | 'side' | 'whole'

/** B2: everything outside the region is dimmed to about 25 %. Dimmed context bones (e.g. chest: spine) 60 %. */
export const DIMMED_OPACITY = 0.25
export const CONTEXT_OPACITY = 0.6

type Rect = { x: number; y: number; width: number; height: number }
type ScreenPoint = { x: number; y: number; onScreen: boolean }

/** Test-only state (`__xrayDebug`): the contract fields plus X5's probes. Never in a production build. */
export interface SkeletonDebug extends XrayDebug {
  ready: boolean
  /** bumps whenever a new camera framing is requested; a frame drawn after it has `frameSeq === focusSeq` */
  focusSeq: number
  frameSeq: number
  /** the last frame was framed for the stage's current size (false while a resize is still being re-framed) */
  framedForSize: boolean
  camera: CameraView
  region: string | null
  side: string | null
  view: string | null
  planeMirrored: boolean | null
  orientationVerified: boolean | null
  plane: { kind: string; normal: number[]; center: number[]; width: number; height: number } | null
  /** height (m) of the highlighted region's focus box; the plane is 1.2 x this (C4) */
  regionHeight: number | null
  planeOpacity: number | null
  /** page coordinates (CSS px) of a visible surface point of the first region bone, its mirror bone, a dimmed bone */
  probe: ScreenPoint | null
  oppositeProbe: ScreenPoint | null
  dimProbe: ScreenPoint | null
  /** image coordinate (u right, t down, 0..1) -> page point, or null when no plane is drawn */
  uvToScreen: (u: number, t: number) => ScreenPoint | null
  /** C7: ms from the start of the GLB load to the first full frame (mark taken in ModelView), null until then */
  modelReadyMs: number | null
  triangles: number | null
  /** C7: 'peel' = depth-peeled translucency (default); 'opaque' = the opaque/alpha fallback for weak devices */
  dimMode: 'peel' | 'opaque'
  /** C7: GLB download + parse + shaders + first frame (ModelView's own mark) */
  glbMs: number | null
  /** C7: mean frame interval (ms) over the last measureFrames() run */
  avgFrameMs: number | null
  /** C7: the GPU the browser reports (WEBGL_debug_renderer_info), else 'unknown' */
  gl: { renderer: string; maxTextureSize: number | 'unknown' }
  /** C7: rotate the camera continuously for ms (default 3000) and resolve with the mean frame interval */
  measureFrames: (ms?: number) => Promise<number>
}

const MEDIA_REDUCED = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
const MEDIA_NARROW = typeof matchMedia === 'function' ? matchMedia('(max-width: 720px), (pointer: coarse)') : null

/** C7: weak devices (<= 4 GB or <= 4 cores) dim with plain alpha blending instead of the depth-peeled pass. */
function weakDevice(): boolean {
  const n = navigator as Navigator & { deviceMemory?: number }
  return (n.deviceMemory ?? 99) <= 4 || (n.hardwareConcurrency ?? 99) <= 4
}

const NO_MEASURE: THREE.Vector3[] = []
const NO_ERASE: { index: number; center: THREE.Vector3; radius: number }[] = []
const NO_CLIP = DEFAULT_CLIP // mode 'off': no cut in the X-ray view
const WINDOW = { centre: 400, width: 1800 }

/**
 * ANN-67 X5 (OWNER: X5). Reference skeleton + region highlight + X-ray plane (ACs B1-B5, C1-C7).
 * - one asset for everyone (B1): `manifest.reference.glb`, never a per-user model;
 * - the highlight is `image.highlight` exactly as the server resolved it (B5: the side comes from there only);
 * - the plane is display only: brightness/contrast/opacity are uniforms / CSS filters (C5); no measuring (C4).
 */
export default function SkeletonView(props: {
  base: string
  manifest: XrayReferenceManifest
  image: XrayImage
  mode: XrayMode
  /** C7: performance.now() when the view unlocked (Confirm tapped); modelReadyMs counts from here */
  t0?: number
}) {
  const { base, manifest, image, mode } = props
  const highlight = image.highlight
  const placement = highlight?.placement ?? 'side_by_side'
  const view = highlight?.view ?? image.confirmed?.view ?? 'OTHER'
  const side = highlight?.side ?? null
  const imageUrl = join(base, image.file)
  const aspect = imageAspect(image)

  const [structures, setStructures] = useState<Structure[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [engine, setEngine] = useState<ModelEngine | null>(null)
  const [ready, setReady] = useState(false)
  const [camView, setCamView] = useState<CameraView>('region')
  const [skeletonOn, setSkeletonOn] = useState(true)
  const [opacity, setOpacity] = useState(0.9)
  const [brightness, setBrightness] = useState(1)
  const [contrast, setContrast] = useState(1)
  const [flip, setFlip] = useState(false)
  const [texture, setTexture] = useState<THREE.Texture | null>(null)
  const [fastDim, setFastDim] = useState(weakDevice)
  const frameClock = useRef({ last: 0, slow: 0 })
  const [reducedMotion, setReducedMotion] = useState(!!MEDIA_REDUCED?.matches)
  const lowPower = !!MEDIA_NARROW?.matches

  const wrapRef = useRef<HTMLDivElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const captionRef = useRef<HTMLParagraphElement>(null)
  const orientRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<SVGSVGElement>(null)

  useEffect(() => {
    const m = MEDIA_REDUCED
    if (!m) return
    const on = () => setReducedMotion(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])

  // the reference model's structure list (served by the viewer itself, like the GLB)
  useEffect(() => {
    let off = false
    fetch(manifest.reference.manifest)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json() as Promise<Manifest>
      })
      .then((m) => !off && setStructures(normalise(m)))
      .catch((e) => !off && setError(`Could not load the reference skeleton (${e?.message ?? e}).`))
    return () => {
      off = true
    }
  }, [manifest.reference.manifest])

  // the X-ray as a texture for the plane: loaded once per file; display edits never re-request it (C5)
  useEffect(() => {
    let off = false
    let tex: THREE.Texture | null = null
    new THREE.TextureLoader().load(
      imageUrl,
      (t) => {
        if (off) return t.dispose()
        t.colorSpace = THREE.NoColorSpace
        t.anisotropy = 4
        tex = t
        setTexture(t)
      },
      undefined,
      () => !off && setError(XRAY_COPY.e8Undecodable),
    )
    return () => {
      off = true
      tex?.dispose()
    }
  }, [imageUrl])

  // ---------------------------------------------------------------- highlight
  const indexById = useMemo(() => new Map((structures ?? []).map((s, i) => [s.id, i])), [structures])
  const accentBones = useMemo(() => (highlight?.bones ?? []).filter((b) => !b.dimmed && indexById.has(b.id)), [highlight, indexById])
  const contextIds = useMemo(() => new Set((highlight?.bones ?? []).filter((b) => b.dimmed).map((b) => b.id)), [highlight])
  const regionSet = useMemo(() => accentBones.map((b) => indexById.get(b.id)!), [accentBones, indexById])
  const hasRegion = !!highlight?.region_id && accentBones.length > 0

  const states = useMemo<StructureState[]>(
    () =>
      (structures ?? []).map((s) => ({
        visible: skeletonOn,
        opacity: !hasRegion || regionSet.includes(indexById.get(s.id)!) ? 1 : contextIds.has(s.id) ? CONTEXT_OPACITY : DIMMED_OPACITY,
      })),
    [structures, skeletonOn, hasRegion, regionSet, indexById, contextIds],
  )

  // ---------------------------------------------------------------- geometry (needs the loaded engine)
  const geom = useMemo(() => {
    if (!engine) return null
    const byIndex = new Map(engine.items.map((it) => [it.index, it]))
    const midX = engine.bounds.getCenter(new THREE.Vector3()).x
    const parts = accentBones.map((b) => ({ bone: b, item: byIndex.get(indexById.get(b.id)!)!, box: focusBox(byIndex.get(indexById.get(b.id)!)!.box, b.focus, midX) }))
    const focus = new THREE.Box3()
    for (const p of parts) focus.union(p.box)
    const kind = planeKind(view, placement)
    let plane: PlanePlacement | null = null
    if (kind && !focus.isEmpty()) {
      plane = placePlane(focus, planeFrame(kind, side, image.patient_orientation), aspect, engine.items.map((it) => it.box))
    }
    return { byIndex, midX, parts, focus, plane }
  }, [engine, accentBones, indexById, view, placement, side, image.patient_orientation, aspect])

  const planeOn = mode === 'on_body' && !!geom?.plane && !!texture
  const mirrored = geom?.plane ? geom.plane.frame.mirrored !== flip : null

  const xrayPlane = useMemo<XrayPlaneSpec | null>(() => {
    if (!planeOn || !geom?.plane || !texture) return null
    const p = geom.plane
    return { texture, center: p.center, uAxis: p.frame.u, vAxis: p.frame.v, width: p.width, height: p.height, mirrored: !!mirrored, opacity, brightness, contrast }
  }, [planeOn, geom, texture, mirrored, opacity, brightness, contrast])

  // ---------------------------------------------------------------- camera
  const seqRef = useRef(0)
  const focus = useMemo<FocusRequest | null>(() => {
    if (!engine || !geom) return null
    const sd = sideDir(side)
    const regionBox = geom.focus.isEmpty() ? engine.bounds.clone() : geom.focus.clone()
    if (planeOn && geom.plane) regionBox.union(planeBox(geom.plane))
    let box = regionBox
    let dir = Z_FRONT.clone()
    let margin = 1.4
    const cam: CameraView = hasRegion ? camView : camView === 'side' ? 'side' : 'whole'
    if (cam === 'whole') {
      box = engine.bounds.clone()
      margin = 1.12
    } else if (cam === 'side') dir = sd.clone()
    else if (cam === 'region' && planeOn) {
      // a three-quarter view, so the plane and the bones behind it are both visible
      dir = view === 'LAT' ? sd.clone().multiplyScalar(0.85).addScaledVector(Z_FRONT, 0.45) : Z_FRONT.clone().multiplyScalar(0.85).addScaledVector(sd, 0.45)
      dir.addScaledVector(Y_UP, 0.25).normalize()
    }
    seqRef.current += 1
    return { box, dir, up: Y_UP.clone(), margin, seq: seqRef.current }
  }, [engine, geom, planeOn, camView, hasRegion, side, view])

  // probe points (world) for the current camera direction
  const probes = useMemo(() => {
    if (!engine || !geom || !focus) return null
    const dir = focus.dir
    const first = geom.parts[0]
    const accent = first ? frontVertex(first.item.mesh, first.box, dir) : null
    let opposite: THREE.Vector3 | null = null
    const twin = first && side !== 'B' ? mirrorId(first.bone.id) : null
    if (twin && indexById.has(twin)) {
      const it = geom.byIndex.get(indexById.get(twin)!)
      if (it) opposite = frontVertex(it.mesh, focusBox(it.box, first.bone.focus, geom.midX), dir)
    }
    const dimId = ['femur_right', 'humerus_right', 'femur_left', 'humerus_left'].find((id) => indexById.has(id) && !regionSet.includes(indexById.get(id)!) && !contextIds.has(id))
    const dimItem = dimId ? geom.byIndex.get(indexById.get(dimId)!) : undefined
    const dim = dimItem ? frontVertex(dimItem.mesh, dimItem.box, dir) : null
    return { accent, opposite, dim }
  }, [engine, geom, focus, side, indexById, regionSet, contextIds])

  // ---------------------------------------------------------------- test hook + overlay positions
  const dbg = useRef<SkeletonDebug | null>(null)
  // Built only in test-hook builds: the literal below is dead code (and gone from the bundle) in production.
  if (TEST_HOOKS && !dbg.current) dbg.current = {
    mode,
    assetUrl: manifest.reference.glb,
    highlighted: [],
    dimmedOpacity: DIMMED_OPACITY,
    planeMesh: false,
    planeAspect: null,
    imageAspect: aspect,
    badgeRect: null,
    highlightScreenRect: null,
    ready: false,
    focusSeq: 0,
    frameSeq: 0,
    framedForSize: false,
    camera: 'region',
    region: null,
    side: null,
    view: null,
    planeMirrored: null,
    orientationVerified: null,
    plane: null,
    regionHeight: null,
    planeOpacity: null,
    probe: null,
    oppositeProbe: null,
    dimProbe: null,
    uvToScreen: () => null,
    modelReadyMs: null,
    triangles: null,
    dimMode: 'peel',
    glbMs: null,
    avgFrameMs: null,
    gl: { renderer: 'unknown', maxTextureSize: 'unknown' },
    measureFrames: async () => 0,
  }
  const live = useRef({ geom, probes, planeOn, mirrored, focus, mode })
  live.current = { geom, probes, planeOn, mirrored, focus, mode }

  useEffect(() => {
    // The `if (TEST_HOOKS)` wrapper is required: it removes this block (and the hook name) from production builds.
    if (TEST_HOOKS) exposeTestHook('__xrayDebug', dbg.current)
  }, [])

  useEffect(() => {
    if (!TEST_HOOKS) return
    const d = dbg.current!
    d.mode = mode
    d.highlighted = (highlight?.bones ?? []).filter((b) => !b.dimmed).map((b) => b.id)
    d.imageAspect = aspect
    d.region = highlight?.region_id ?? null
    d.side = side
    d.view = view
    d.camera = camView
    d.ready = ready
    d.dimMode = fastDim ? 'opaque' : 'peel'
    d.planeMesh = !!xrayPlane
    d.planeAspect = xrayPlane ? xrayPlane.width / xrayPlane.height : null
    d.planeMirrored = xrayPlane ? xrayPlane.mirrored : null
    d.orientationVerified = geom?.plane ? geom.plane.frame.verified : null
    d.plane = xrayPlane && geom?.plane
      ? { kind: geom.plane.frame.kind, normal: geom.plane.frame.normal.toArray(), center: geom.plane.center.toArray(), width: geom.plane.width, height: geom.plane.height }
      : null
    d.regionHeight = geom && !geom.focus.isEmpty() ? geom.focus.max.y - geom.focus.min.y : null
    d.planeOpacity = xrayPlane ? xrayPlane.opacity : null
    d.focusSeq = focus?.seq ?? 0
    d.badgeRect = rectOf(document.querySelector('[data-testid="xray-badge"]'))
    if (mode === 'xray_only') {
      d.highlightScreenRect = null
      d.probe = d.oppositeProbe = d.dimProbe = null
    }
  })

  const onFrame = useCallback((camera: THREE.PerspectiveCamera, size: { width: number; height: number }, applied: { seq: number; w: number; h: number }) => {
    // C7: a slow stretch of continuous frames (under 10 fps, six in a row) switches to the cheap dimming pass
    const now = performance.now()
    const clk = frameClock.current
    const dt = now - clk.last
    clk.last = now
    if (dt < 400) {
      clk.slow = dt > 100 ? clk.slow + 1 : Math.max(0, clk.slow - 1)
      if (clk.slow >= 6) {
        clk.slow = -1e9
        setFastDim(true)
      }
    }
    const { geom, probes, planeOn, mirrored, mode } = live.current
    const wrap = wrapRef.current
    if (!wrap || !geom) return
    const r = wrap.getBoundingClientRect()
    const project = (p: THREE.Vector3 | null): ScreenPoint | null => {
      if (!p) return null
      const v = p.clone().project(camera)
      return { x: r.left + (v.x * 0.5 + 0.5) * size.width, y: r.top + (-v.y * 0.5 + 0.5) * size.height, onScreen: Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 && v.z < 1 }
    }
    // D3: the caption sits just above the plane's top edge
    const cap = captionRef.current
    if (cap && planeOn && geom.plane) {
      const top = project(planePoint(geom.plane, 0.5, 0, false))
      if (top) cap.style.transform = `translate(${Math.round(top.x - r.left)}px, ${Math.round(top.y - r.top)}px) translate(-50%, -100%)`
    }
    if (!TEST_HOOKS) return
    const d = dbg.current!
    // the framing this frame was really drawn with, and whether it was framed for this frame's viewport size
    d.frameSeq = applied.seq
    d.framedForSize = applied.w === size.width && applied.h === size.height
    if (mode === 'xray_only') return
    // D1: the on-screen rectangle of the highlighted bones (focus parts), clipped to the 3D view
    let rect: Rect | null = null
    for (const part of geom.parts) {
      for (let i = 0; i < 8; i++) {
        const b = part.box
        const c = new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z)
        const s = project(c)!
        const x = Math.min(Math.max(s.x, r.left), r.right), y = Math.min(Math.max(s.y, r.top), r.bottom)
        rect = rect ? grow(rect, x, y) : { x, y, width: 0, height: 0 }
      }
    }
    d.highlightScreenRect = rect
    d.badgeRect = rectOf(document.querySelector('[data-testid="xray-badge"]'))
    d.probe = project(probes?.accent ?? null)
    d.oppositeProbe = project(probes?.opposite ?? null)
    d.dimProbe = project(probes?.dim ?? null)
    d.uvToScreen = (u, t) => (planeOn && geom.plane ? project(planePoint(geom.plane, u, t, !!mirrored)) : null)
  }, [])

  const invalidateRef = useRef<() => void>(() => {})
  const onInvalidate = useCallback((fn: () => void) => {
    invalidateRef.current = fn
  }, [])
  const onEngine = useCallback((e: ModelEngine | null) => {
    setEngine(e)
    if (!TEST_HOOKS || !e || !dbg.current) return
    const d = dbg.current
    // C7 measurement set for the real-phone run (test-hook builds only)
    try {
      const ctx = e.renderer.getContext()
      const ext = ctx.getExtension('WEBGL_debug_renderer_info')
      d.gl = {
        renderer: ext ? String(ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown',
        maxTextureSize: Number(ctx.getParameter(ctx.MAX_TEXTURE_SIZE)) || 'unknown',
      }
    } catch {
      d.gl = { renderer: 'unknown', maxTextureSize: 'unknown' }
    }
    d.measureFrames = (ms = 3000) =>
      new Promise<number>((resolve) => {
        const cam = e.camera
        const c = e.bounds.getCenter(new THREE.Vector3())
        const start = performance.now()
        let last = start
        let n = 0
        let total = 0
        const tick = () => {
          const now = performance.now()
          total += now - last
          n += 1
          last = now
          const off = cam.position.clone().sub(c).applyAxisAngle(Y_UP, 0.01)
          cam.position.copy(c).add(off)
          cam.lookAt(c)
          invalidateRef.current()
          if (now - start < ms) requestAnimationFrame(tick)
          else {
            d.avgFrameMs = Math.round((total / Math.max(1, n)) * 10) / 10
            resolve(d.avgFrameMs)
          }
        }
        requestAnimationFrame(tick)
      })
  }, [props.t0])
  const onLoaded = useCallback((info: { ms: number; triangles: number }) => {
    if (TEST_HOOKS) {
      dbg.current!.glbMs = Math.round(info.ms)
      dbg.current!.modelReadyMs = Math.round(props.t0 !== undefined ? performance.now() - props.t0 : info.ms)
      dbg.current!.triangles = info.triangles
    }
    setReady(true)
  }, [props.t0])
  const noop = useCallback(() => {}, [])
  const preset = useMemo(() => ({ name: 'anterior' as const, seq: 0 }), [])

  const filter = `brightness(${brightness}) contrast(${contrast})`
  const lateralUnverified = view === 'LAT' && placement === 'on_body' && !(geom?.plane?.frame.verified ?? !!image.patient_orientation)
  // P1: a PNG/JPEG may be a photo of a film (possibly seen from behind), so EVERY plane view gets the note and
  // Flip. Flip moves only the image; the highlighted side always follows the side the user chose (B5).
  const isPhoto = image.source_format !== 'DICOM'
  const flipOffered = planeOn && (isPhoto || lateralUnverified)
  const show3d = mode !== 'xray_only'
  const showPanel = mode !== 'on_body'

  return (
    <section
      ref={sectionRef}
      className="xray-skeleton"
      data-testid="xray-skeleton"
      data-mode={mode}
      data-ready={ready ? 'true' : 'false'}
      aria-label={XRAY_COPY.referenceLabel}
    >
      <div className="xray-views">
        <div className="xray-stage" hidden={!show3d}>
          <div
            ref={wrapRef}
            className="xray-canvas"
            data-testid="model-canvas"
            tabIndex={0}
            role="img"
            aria-label={`${XRAY_COPY.referenceLabel}. Arrow keys turn it, plus and minus zoom.`}
          >
            {structures && !error && (
              <Suspense fallback={null}>
                <ModelView
                  mode="xray"
                  glbUrl={manifest.reference.glb}
                  structures={structures}
                  states={states}
                  volume={null}
                  lpsToGltf={IDENTITY}
                  clip={NO_CLIP}
                  window={WINDOW}
                  ctOpacity={0}
                  isolated={-1}
                  selected={-1}
                  preset={preset}
                  dark
                  reducedMotion={reducedMotion}
                  lowPower={lowPower}
                  onLoaded={onLoaded}
                  onError={setError}
                  onHover={noop}
                  onPick={noop}
                  onBounds={noop}
                  tool="view"
                  onErase={noop}
                  erasures={NO_ERASE}
                  hoverEnabled={false}
                  orientEl={orientRef}
                  measuring={false}
                  measurePts={NO_MEASURE}
                  onMeasure={noop}
                  measureEl={measureRef}
                  regionSet={regionSet}
                  focus={focus}
                  xrayPlane={xrayPlane}
                  fastDimming={fastDim}
                  onEngine={onEngine}
                  onInvalidate={onInvalidate}
                  onFrame={onFrame}
                />
              </Suspense>
            )}
            <div ref={orientRef} className="xray-orient" aria-hidden="true" />
            <svg ref={measureRef} className="xray-measure-unused" aria-hidden="true" />
            {planeOn && (
              <div ref={captionRef} className="xray-plane-caption-3d">
                <PlaneCaption />
              </div>
            )}
            {!ready && !error && <p className="xray-status" role="status">Loading the {XRAY_COPY.referenceLabel.toLowerCase()}â€¦</p>}
            {error && <p className="xray-status xray-error" role="alert">{error}</p>}
          </div>
          {!hasRegion && (
            <p className="xray-not-placed" data-testid="xray-not-placed" role="note">
              {XRAY_COPY.e2OutOfMvp}
            </p>
          )}
        </div>
        {showPanel && (
          <figure className="xray-panel" data-testid="xray-panel">
            <img
              src={imageUrl}
              alt="Your X-ray (display copy)"
              style={{ filter, aspectRatio: String(aspect) }}
              width={image.dimensions.columns}
              height={image.dimensions.rows}
              draggable={false}
            />
            <figcaption>
              <PlaneCaption />
            </figcaption>
          </figure>
        )}
      </div>

      <div className="xray-controls" role="group" aria-label="View controls">
        {show3d && (
          <div className="xray-control-group" role="group" aria-label="Camera">
            {(hasRegion ? (['region', 'front', 'side', 'whole'] as CameraView[]) : (['whole', 'side'] as CameraView[])).map((c) => (
              <button
                key={c}
                type="button"
                className="xray-btn"
                aria-pressed={(hasRegion ? camView : camView === 'side' ? 'side' : 'whole') === c}
                data-testid={`xray-cam-${c}`}
                onClick={() => setCamView(c)}
              >
                {CAMERA_LABEL[c]}
              </button>
            ))}
          </div>
        )}
        {show3d && (
          <label className="xray-check">
            <input type="checkbox" checked={skeletonOn} onChange={(e) => setSkeletonOn(e.target.checked)} data-testid="xray-skeleton-toggle" />
            Show skeleton
          </label>
        )}
        {planeOn && (
          <label className="xray-range">
            X-ray opacity
            <input type="range" min={0.2} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(+e.target.value)} data-testid="xray-opacity" />
          </label>
        )}
        <label className="xray-range">
          Brightness
          <input type="range" min={0.5} max={1.5} step={0.05} value={brightness} onChange={(e) => setBrightness(+e.target.value)} data-testid="xray-brightness" />
        </label>
        <label className="xray-range">
          Contrast
          <input type="range" min={0.5} max={2} step={0.05} value={contrast} onChange={(e) => setContrast(+e.target.value)} data-testid="xray-contrast" />
        </label>
        {flipOffered && (
          <div className="xray-control-group xray-orientation" data-testid="xray-orientation-unverified">
            <span>{isPhoto ? XRAY_COPY.photoOrientationNote : XRAY_COPY.orientationNotVerified}</span>
            <button type="button" className="xray-btn" aria-pressed={flip} onClick={() => setFlip((f) => !f)} data-testid="xray-flip">
              {isPhoto ? XRAY_COPY.flipImage : 'Flip'}
            </button>
          </div>
        )}
        <a className="xray-btn xray-original" href={imageUrl} target="_blank" rel="noreferrer" data-testid="xray-view-original">
          View original
        </a>
      </div>
    </section>
  )
}

const CAMERA_LABEL: Record<CameraView, string> = {
  region: 'Region',
  front: 'Front',
  side: 'Side',
  whole: 'Whole skeleton',
}

const IDENTITY = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
]

function rectOf(el: Element | null): Rect | null {
  if (!el) return null
  const b = el.getBoundingClientRect()
  return { x: b.left, y: b.top, width: b.width, height: b.height }
}

function grow(r: Rect, x: number, y: number): Rect {
  const x0 = Math.min(r.x, x), y0 = Math.min(r.y, y)
  const x1 = Math.max(r.x + r.width, x), y1 = Math.max(r.y + r.height, y)
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}
