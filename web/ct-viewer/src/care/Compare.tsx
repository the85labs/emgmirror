import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { checkGeometry, gltfToLps, lpsToGltf, type Vec3 } from '../lib/coords'
import { hasModel, join, loadJob, loadManifest, normalise, scanInfo, validJob, type JobStatus, type Manifest } from '../lib/manifest'
import { preset, WINDOW_PRESETS, type WindowState } from '../lib/windows'
import { DEFAULT_CLIP } from '../model/clip'
import type { CameraPose, StructureState, ViewPreset } from '../model/ModelView'
import { defaultOpacity } from '../lib/appearance'
import { COPY } from '../ui/copy'
import VersionTag from '../ui/VersionTag'
import { CARE } from './copy'

const ModelView = lazy(() => import('../model/ModelView'))
const SliceView = lazy(() => import('../slices/SliceView'))
const VolumeView = lazy(() => import('../volume/VolumeView'))

type Side = 'A' | 'B'
type Tab = 'model' | 'volume' | 'slices'
const OTHER: Record<Side, Side> = { A: 'B', B: 'A' }
const SIDES: Side[] = ['A', 'B']

/** A position in LPS mm set in one pane: where it came from and how (model click or slice crosshair). */
interface SharedPoint {
  lps: Vec3
  origin: Side
  kind: 'model' | 'slices'
  seq: number
}

const PRESETS: ViewPreset[] = ['anterior', 'posterior', 'left', 'right', 'superior', 'inferior']
const sameWin = (a: WindowState, b: WindowState) => Math.abs(a.centre - b.centre) < 0.5 && Math.abs(a.width - b.width) < 0.5

/** The two job ids of `?compare=<jobA>,<jobB>` (null unless both are valid and different). */
export function compareJobs(search: string): [string, string] | null {
  const raw = new URLSearchParams(search).get('compare')
  if (!raw) return null
  const [a, b] = raw.split(',').map((s) => validJob(s.trim()))
  return a && b && a !== b ? [a, b] : null
}

/**
 * Post-op compare (ANN-86 DW-5): two of my cases (or cases shared with me) side by side. Each pane has its own
 * view switch; "Both panes" sets both. While "Link views" is on, the 3D camera (glTF metres), the slice position
 * (LPS mm) and the contrast follow each other. This aligns scan coordinates only: there is no registration.
 */
export default function Compare() {
  const jobs = useMemo(() => compareJobs(location.search), [])
  const [locked, setLocked] = useState(true)
  const [tabs, setTabs] = useState<Record<Side, Tab>>({ A: 'model', B: 'model' })
  const [poses, setPoses] = useState<Record<Side, CameraPose | null>>({ A: null, B: null })
  const lastPose = useRef<Record<Side, CameraPose | null>>({ A: null, B: null })
  const [points, setPoints] = useState<Record<Side, SharedPoint | null>>({ A: null, B: null })
  const [wins, setWins] = useState<Record<Side, WindowState>>({ A: preset('soft'), B: preset('soft') })
  const [dragMode, setDragMode] = useState<'windowing' | 'crosshair'>('windowing')
  const [volView, setVolView] = useState<{ name: ViewPreset; seq: number }>({ name: 'anterior', seq: 0 })
  const [modelView, setModelView] = useState<{ name: ViewPreset; seq: number }>({ name: 'anterior', seq: 0 })
  const seq = useRef(0)
  const lockedRef = useRef(locked)
  lockedRef.current = locked

  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
    document.title = CARE.compareTitle
  }, [])

  const onCamera = useCallback((side: Side, pose: CameraPose) => {
    lastPose.current[side] = pose
    if (!lockedRef.current) return
    lastPose.current[OTHER[side]] = pose
    setPoses((p) => ({ ...p, [OTHER[side]]: { ...pose, seq: ++seq.current } }))
  }, [])
  const onPoint = useCallback((side: Side, lps: Vec3, kind: 'model' | 'slices') => {
    const pt: SharedPoint = { lps, origin: side, kind, seq: ++seq.current }
    setPoints((p) => (lockedRef.current ? { A: pt, B: pt } : { ...p, [side]: pt }))
  }, [])
  const onWindow = useCallback((side: Side, w: WindowState) => {
    setWins((cur) => {
      const mine = sameWin(cur[side], w) && cur[side].preset === w.preset ? cur[side] : w
      const other = lockedRef.current && !sameWin(cur[OTHER[side]], w) ? w : cur[OTHER[side]]
      if (mine === cur[side] && other === cur[OTHER[side]]) return cur
      return { [side]: mine, [OTHER[side]]: other } as Record<Side, WindowState>
    })
  }, [])

  function toggleLock() {
    const next = !locked
    setLocked(next)
    if (!next) return
    // linking again: B takes A's camera, position and contrast
    const pa = lastPose.current.A
    if (pa) setPoses((p) => ({ ...p, B: { ...pa, seq: ++seq.current } }))
    setPoints((p) => ({ A: p.A, B: p.A ?? p.B }))
    setWins((w) => ({ A: w.A, B: w.A }))
  }

  // read-only test hook: what each pane is showing
  useEffect(() => {
    ;(window as unknown as { __ctvCompareState: unknown }).__ctvCompareState = { locked, tabs, points, wins }
  }, [locked, tabs, points, wins])

  if (!jobs) {
    return (
      <div className="compare compare-empty" role="alert">
        <p>{CARE.compareNeedTwo}</p>
        <a className="button-link" href="/">
          {COPY.product}
        </a>
      </div>
    )
  }

  return (
    <div className="compare" data-testid="compare">
      <header className="compare-top">
        <h1>{CARE.compareTitle}</h1>
        <p className="compare-aligned" role="note" data-testid="compare-aligned">
          {CARE.compareAligned}
        </p>
        <div className="compare-controls">
          <div className="group" role="group" aria-label={CARE.compareBoth}>
            <span className="group-label">{CARE.compareBoth}</span>
            {(['model', 'volume', 'slices'] as const).map((t) => (
              <button key={t} aria-pressed={tabs.A === t && tabs.B === t} onClick={() => setTabs({ A: t, B: t })} data-testid={`compare-both-${t}`}>
                {CARE.orModes[t]}
              </button>
            ))}
          </div>
          <label className="compare-lock" title={CARE.compareLockHint}>
            <input type="checkbox" checked={locked} onChange={toggleLock} data-testid="compare-lock" />
            <span>{CARE.compareLock}</span>
          </label>
          <div className="group" role="group" aria-label={COPY.cameraLabel}>
            <span className="group-label">{COPY.cameraLabel}</span>
            {PRESETS.map((p) => (
              <button
                key={p}
                onClick={() => {
                  setModelView((v) => ({ name: p, seq: v.seq + 1 }))
                  setVolView((v) => ({ name: p, seq: v.seq + 1 }))
                }}
              >
                {p[0].toUpperCase() + p.slice(1)}
              </button>
            ))}
          </div>
          <div className="group" role="group" aria-label={CARE.compareDrag}>
            <span className="group-label">{CARE.compareDrag}</span>
            {(['windowing', 'crosshair'] as const).map((m) => (
              <button key={m} aria-pressed={dragMode === m} onClick={() => setDragMode(m)}>
                {CARE.compareDragModes[m]}
              </button>
            ))}
          </div>
        </div>
      </header>
      <main className="compare-panes">
        {SIDES.map((side, i) => (
          <ComparePane
            key={side}
            side={side}
            job={jobs[i]}
            tab={tabs[side]}
            onTab={(t) => setTabs((cur) => ({ ...cur, [side]: t }))}
            pose={poses[side]}
            onCamera={onCamera}
            point={points[side]}
            onPoint={onPoint}
            win={wins[side]}
            onWindow={onWindow}
            dragMode={dragMode}
            modelView={modelView}
            volView={volView}
          />
        ))}
      </main>
      <footer className="notice">
        <p>
          <strong>{COPY.ruoShort}.</strong> {COPY.noticeFor('pipeline')}
        </p>
        <VersionTag />
      </footer>
    </div>
  )
}

interface PaneProps {
  side: Side
  job: string
  tab: Tab
  onTab: (t: Tab) => void
  pose: CameraPose | null
  onCamera: (side: Side, pose: CameraPose) => void
  point: SharedPoint | null
  onPoint: (side: Side, lps: Vec3, kind: 'model' | 'slices') => void
  win: WindowState
  onWindow: (side: Side, w: WindowState) => void
  dragMode: 'windowing' | 'crosshair'
  modelView: { name: ViewPreset; seq: number }
  volView: { name: ViewPreset; seq: number }
}

function ComparePane(p: PaneProps) {
  const base = `/results/${p.job}/`
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [status, setStatus] = useState<JobStatus | null>(null)
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<Record<Tab, boolean>>({ model: true, volume: false, slices: false })
  const [modelReady, setModelReady] = useState(false)
  const [sliceStatus, setSliceStatus] = useState<{ loading: boolean; error?: string }>({ loading: false })
  const [volStatus, setVolStatus] = useState<{ loading: boolean; error?: string }>({ loading: false })

  useEffect(() => {
    let live = true
    ;(async () => {
      const st = await loadJob(p.job).catch(() => null)
      if (!live) return
      if (!st) return setMissing(true)
      setStatus(st)
      try {
        const m = await loadManifest(base)
        if (live) setManifest(m)
      } catch (e) {
        if (live) setError(String((e as Error).message ?? e))
      }
    })()
    return () => {
      live = false
    }
  }, [p.job, base])

  useEffect(() => {
    setOpened((o) => (o[p.tab] ? o : { ...o, [p.tab]: true }))
  }, [p.tab])

  const structures = useMemo(() => (manifest ? normalise(manifest) : []), [manifest])
  const states = useMemo<StructureState[]>(
    () => structures.map((x) => ({ visible: !/^(body_|skin|subcutaneous_fat|torso_fat)/.test(x.id), opacity: defaultOpacity(x.material, x.id) })),
    [structures],
  )
  const visible = useMemo(() => states.map((s) => s.visible), [states])
  const geo = useMemo(
    () => checkGeometry({ hasModel: hasModel(manifest), lpsToGltf: manifest ? manifest.lps_to_gltf : undefined, intake: manifest?.intake ?? undefined }),
    [manifest],
  )
  const scan = useMemo(() => scanInfo(manifest, null), [manifest])
  const { side, onPoint, onCamera, onWindow } = p
  // a pane whose geometry cannot be trusted neither sends nor takes linked positions
  const point = geo.ok ? p.point : null
  const marker = point && geo.lpsToGltf ? lpsToGltf(geo.lpsToGltf, point.lps) : null
  const linkPoint = point ? { lps: point.lps, source: point.origin === side && point.kind === 'slices' ? 'slices' : 'compare', seq: point.seq } : null
  const v = manifest?.volumes ?? {}
  const ctUrl = manifest ? join(base, v.ct_preview ?? v.ct ?? 'ct.nii.gz') : ''
  const renderUrl = manifest ? join(base, v.ct_render ?? v.ct_preview ?? v.ct ?? 'ct.nii.gz') : ''
  const labelsFile = manifest ? (v.labels_preview ?? v.labels ?? null) : null

  useEffect(() => {
    const w = window as unknown as { __ctvCompare?: Record<string, unknown> }
    w.__ctvCompare = { ...(w.__ctvCompare ?? {}), [side]: { job: p.job, tab: p.tab, lps: point?.lps ?? null, win: p.win, modelReady, linkOk: geo.ok } }
  }, [side, p.job, p.tab, point, p.win, modelReady, geo.ok])

  const onCam = useCallback((pose: CameraPose) => onCamera(side, pose), [onCamera, side])
  const onWin = useCallback((w: WindowState) => onWindow(side, w), [onWindow, side])
  const onCross = useCallback((lps: Vec3) => geo.ok && onPoint(side, lps, 'slices'), [onPoint, side, geo.ok])

  const created = typeof status?.created === 'number' ? new Date(status.created * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : null
  return (
    <section className="compare-pane" aria-label={CARE.comparePane(side)} data-testid={`pane-${side}`}>
      <header className="pane-head">
        <h2>
          {CARE.comparePane(side)} <small className="pane-id">{p.job.slice(0, 8)}</small>
        </h2>
        {created && <span className="pane-meta">{created}</span>}
        {status?.access === 'shared' && <span className="pane-badge">{CARE.compareShared}</span>}
        <div className="group pane-tabs" role="group" aria-label={CARE.orModeLabel}>
          {(['model', 'volume', 'slices'] as const).map((t) => (
            <button key={t} aria-pressed={p.tab === t} onClick={() => p.onTab(t)} data-testid={`pane-${side}-tab-${t}`}>
              {CARE.orModes[t]}
            </button>
          ))}
        </div>
        {scan.ct && (
          <label className="field">
            <span>{COPY.windowLabel}</span>
            <select value={p.win.preset} onChange={(e) => e.target.value !== 'custom' && onWin(preset(e.target.value as 'soft'))} data-testid={`pane-${side}-window`}>
              {WINDOW_PRESETS.map((w) => (
                <option key={w.name} value={w.name}>
                  {w.label}
                </option>
              ))}
              {p.win.preset === 'custom' && <option value="custom">{COPY.windowCustom(p.win)}</option>}
            </select>
          </label>
        )}
      </header>
      {manifest && !geo.ok && geo.reason && <p className="pane-note" role="note">{CARE.compareLinkOff(geo.reason)}</p>}
      <div className="pane-body">
        {missing && (
          <p className="pane-missing" role="alert" data-testid={`pane-${side}-missing`}>
            {CARE.compareMissing}
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {!manifest && !missing && !error && (
          <p className="loading" role="status">
            {CARE.compareLoading}
          </p>
        )}
        {manifest && (
          <>
            <div className={`canvas-wrap ${p.tab === 'model' ? '' : 'hidden'}`} data-testid="model-canvas" tabIndex={0} role="img" aria-label={COPY.canvasLabel}>
              {hasModel(manifest) ? (
                <Suspense fallback={null}>
                  <ModelView
                    glbUrl={join(base, manifest.combined.web)}
                    structures={structures}
                    states={states}
                    volume={null}
                    lpsToGltf={manifest.lps_to_gltf}
                    clip={DEFAULT_CLIP}
                    window={p.win}
                    ctOpacity={0}
                    isolated={-1}
                    selected={-1}
                    preset={p.modelView}
                    dark
                    reducedMotion
                    lowPower
                    onLoaded={() => setModelReady(true)}
                    onError={setError}
                    onHover={() => undefined}
                    onPick={() => undefined}
                    onBounds={() => undefined}
                    tool="view"
                    onErase={() => undefined}
                    erasures={[]}
                    hoverEnabled={false}
                    orientEl={{ current: null }}
                    measuring={false}
                    measurePts={[]}
                    onMeasure={() => undefined}
                    measureEl={{ current: null }}
                    onLocate={geo.ok && geo.lpsToGltf ? (pt) => onPoint(side, gltfToLps(geo.lpsToGltf!, [pt.x, pt.y, pt.z]), 'model') : undefined}
                    marker={marker}
                    syncCamera={p.pose}
                    onCamera={onCam}
                  />
                </Suspense>
              ) : (
                <p className="pane-note">{CARE.compareNoModel}</p>
              )}
            </div>
            <div className={`canvas-wrap slice-wrap ${p.tab === 'slices' ? '' : 'hidden'}`} data-testid="slice-canvas">
              {opened.slices && (
                <Suspense fallback={null}>
                  <SliceView
                    ctUrl={ctUrl}
                    labelsUrl={labelsFile ? join(base, labelsFile) : null}
                    structures={structures}
                    visible={visible}
                    layout="multi"
                    window={p.win}
                    onWindow={onWin}
                    labelOpacity={0.35}
                    dragMode={p.dragMode}
                    dark
                    zoomSeq={{ factor: 1, seq: 0 }}
                    onStatus={setSliceStatus}
                    ct={scan.ct}
                    linkPoint={linkPoint}
                    onCrosshair={onCross}
                  />
                </Suspense>
              )}
              {sliceStatus.loading && (
                <p className="loading" role="status">
                  {COPY.loadingSlices}
                </p>
              )}
              {sliceStatus.error && <p className="error" role="alert">{sliceStatus.error}</p>}
            </div>
            <div className={`canvas-wrap slice-wrap ${p.tab === 'volume' ? '' : 'hidden'}`} data-testid="volume-canvas">
              {opened.volume && (
                <Suspense fallback={null}>
                  <VolumeView
                    url={renderUrl}
                    ct={scan.ct}
                    range={scan.range}
                    preset="bone"
                    clip={{ on: false, depth: 0, azimuth: 180, elevation: 0 }}
                    view={p.volView}
                    zoomSeq={{ factor: 1, seq: 0 }}
                    dark
                    markerLps={point?.lps ?? null}
                    onStatus={setVolStatus}
                  />
                </Suspense>
              )}
              {volStatus.loading && (
                <p className="loading" role="status">
                  {COPY.loadingVolume}
                </p>
              )}
            </div>
          </>
        )}
      </div>
      {point && (
        <p className="pane-lps" data-testid={`pane-${side}-lps`}>
          LPS {point.lps.map((x) => x.toFixed(1)).join(', ')} mm
        </p>
      )}
    </section>
  )
}
