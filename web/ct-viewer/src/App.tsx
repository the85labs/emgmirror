import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { DRAFT_DIR, hasModel, join, loadAnalysis, loadDraft, meshSource, loadJob, loadManifest, loadPreview, normalise, scanInfo, validJob, type AnalysisResult, type JobStatus, type Manifest, type Preview, type Structure } from './lib/manifest'
import { loadVolume, type VolumeResult } from './lib/volume'
import { preset, rangeWindow, VOLUME_PRESETS, WINDOW_PRESETS, type VolumePresetName, type WindowState } from './lib/windows'
import { DEFAULT_CLIP, type ClipState } from './model/clip'
import type { ModelApi, StructureState, ViewPreset } from './model/ModelView'
import type { SliceApi, SliceLayout } from './slices/SliceView'
import type { ObliqueState } from './slices/ObliqueView'
import type { VolumeApi, VolumeClip } from './volume/VolumeView'
import StructureList from './ui/StructureList'
import Downloads from './ui/Downloads'
import VersionTag from './ui/VersionTag'
import { FileLinks, StructureFacts } from './ui/Facts'
import { COPY } from './ui/copy'
import { defaultOpacity } from './lib/appearance'
import { LABEL_STATUS } from './lib/build'
import { modelHash } from './lib/hash'
import { builtAssets, offlineUrls, registerSW, saveStaticOffline } from './lib/offline'
import { fetchBuffer, versioned } from './lib/fetchCache'
import { mark, timeViewSwitch } from './lib/timings'
import { isPinned, pinCase, rememberRecent, syncOwner, unpinCase } from './lib/pin'
import { prefetchWhenIdle } from './lib/prefetch'
import { isApproved, loadRecord, saveRecord, versionOf, type AuditEvent, type Edit, type ReviewRecord, type Reviewer } from './review/review'
import ReviewPanel from './review/ReviewPanel'
import StatusBar from './ui/StatusBar'
import JobFailed from './ui/JobFailed'
import DeleteJob, { Deleted } from './ui/DeleteJob'
import { jobFromBase } from './lib/jobs'
import ProcessingReport from './ui/ProcessingReport'
import FindingsPanel from './ui/FindingsPanel'
import OrientationMarkers from './ui/OrientationMarkers'
import { useLinkedPosition } from './link/useLinkedPosition'
import PositionReadout from './link/PositionReadout'
import XrayResult from './xray/XrayResult'
import ToolOverlay, { type ActiveTool, type Pending } from './tools/ToolOverlay'
import ToolsBar from './tools/ToolsBar'
import ToolsPanel from './tools/ToolsPanel'
import { useWorkspace } from './tools/useWorkspace'
import { formatValue, measureValue, POINTS } from './tools/measure'
import { LIMITS, newId, type Bookmark, type ToolView, type ViewState } from './tools/workspace'
import type { PickResult, Shape2D } from './tools/overlay'
import { download, fileName, snapshotCanvas } from './tools/snapshot'
import { TOOLS_COPY } from './tools/toolsCopy'
import type { Vec3 } from './lib/coords'
import XrayFailed, { isXrayJob, XrayOpening } from './xray/XrayFailed'
import { rememberView, requestedView, type LastView } from './cases/api'
import OrBar from './care/OrBar'
import ShareDialog, { SharedBanner } from './care/ShareDialog'
import { sharingEnabled } from './care/share'
import { CARE } from './care/copy'
import { EXPLAIN, explainUrl } from './explain/copy'

// DW-2: the 3D model's code starts loading with the page (not after the manifest), in parallel with the data
const modelViewChunk = new URLSearchParams(location.search).has('result') ? import('./model/ModelView') : null
const ModelView = lazy(() => modelViewChunk ?? import('./model/ModelView'))
const SliceView = lazy(() => import('./slices/SliceView'))
const ObliqueView = lazy(() => import('./slices/ObliqueView'))
const VolumeView = lazy(() => import('./volume/VolumeView'))

type Tab = 'model' | 'volume' | 'slices'
type SliceMode = SliceLayout | 'oblique'

function useMedia(q: string): boolean {
  const [m, setM] = useState(() => matchMedia(q).matches)
  useEffect(() => {
    const mq = matchMedia(q)
    const f = () => setM(mq.matches)
    mq.addEventListener('change', f)
    return () => mq.removeEventListener('change', f)
  }, [q])
  return m
}

const PRESETS: { name: ViewPreset; label: string; short: string }[] = [
  { name: 'anterior', label: 'Anterior', short: 'A' },
  { name: 'posterior', label: 'Posterior', short: 'P' },
  { name: 'left', label: 'Left', short: 'L' },
  { name: 'right', label: 'Right', short: 'R' },
  { name: 'superior', label: 'Superior', short: 'S' },
  { name: 'inferior', label: 'Inferior', short: 'I' },
]

export default function App() {
  const base = useMemo(() => new URLSearchParams(location.search).get('result') || 'sample/', [])
  const [manifest, setManifest] = useState<Manifest | null>(null)
  // upload results: the job id (when opened from the upload page) and the preview shown until the 3D model is built
  const job = useMemo(() => validJob(new URLSearchParams(location.search).get('job')), [])
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null)
  // the job's first status answer has arrived (or there is no job): until then no frame is shown (an X-ray job
  // must not flash the CT viewer frame first, Demo 003)
  const [jobChecked, setJobChecked] = useState(!job)
  // ANN-30: the upload this page shows, for "Delete upload" (from ?job= or a /results/<job>/ address)
  const deleteTarget = useMemo(() => job ?? jobFromBase(base), [job, base])
  const [deletedAt, setDeletedAt] = useState<string | null>(null)
  const onDeleted = useCallback((at: string) => {
    setJobStatus(null) // stops following the job
    setDeletedAt(at)
    history.replaceState(null, '', '/') // the deleted upload's address is not kept in this history entry
  }, [])
  const [preview, setPreview] = useState<Preview | null>(null)
  const manifestLoading = useRef(false)
  const previewLoading = useRef(false)
  // CPU draft bones (ANN-73): a coarse model shown until the final manifest replaces it; never measured or downloaded
  const [draft, setDraft] = useState<Manifest | null>(null)
  const draftLoading = useRef(false)
  const finalApplied = useRef(false)
  const [volumeOpened, setVolumeOpened] = useState(false)
  const [volPreset, setVolPreset] = useState<VolumePresetName>('bone')
  const [volClip, setVolClip] = useState<VolumeClip>({ on: false, depth: 0, azimuth: 180, elevation: 0 })
  const [volView, setVolView] = useState<{ name: ViewPreset; seq: number }>({ name: 'anterior', seq: 0 })
  const [volZoom, setVolZoom] = useState({ factor: 1, seq: 0 })
  const [volStatus, setVolStatus] = useState<{ loading: boolean; error?: string; ms?: number }>({ loading: false })
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null)
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  const [structures, setStructures] = useState<Structure[]>([])
  const [states, setStates] = useState<StructureState[]>([])
  const [error, setError] = useState<string | null>(null)
  const [modelReady, setModelReady] = useState(false)
  const [loadInfo, setLoadInfo] = useState<{ ms: number; triangles: number } | null>(null)
  const [detailNote, setDetailNote] = useState<string | null>(null)
  /** the full model is in place (or will not come): nothing else needs the network first */
  const [detailDone, setDetailDone] = useState(false)
  /** opens when the full model may use the network: not while the user waits for the volume or the slices */
  const [detailGate] = useState(() => {
    let open = () => {}
    const promise = new Promise<void>((r) => (open = r))
    return { promise, open }
  })
  const [volume, setVolume] = useState<VolumeResult | null>(null)
  const [fullVolume, setFullVolume] = useState<VolumeResult | null>(null)
  const [bounds, setBounds] = useState<THREE.Box3 | null>(null)
  const [tab, setTab] = useState<Tab>('model')
  const [sliceMode, setSliceMode] = useState<SliceMode>('multi')
  const [slicesOpened, setSlicesOpened] = useState(false)
  const [findingFocus, setFindingFocus] = useState<[number, number, number] | null>(null)
  // loading until the slice view says otherwise: its code downloads on demand
  const [sliceStatus, setSliceStatus] = useState<{ loading: boolean; error?: string }>({ loading: true })
  const [win, setWin] = useState<WindowState>(preset('soft'))
  const [clip, setClip] = useState<ClipState>(DEFAULT_CLIP)
  const [ctOpacity, setCtOpacity] = useState(0.92)
  const [oblique, setOblique] = useState<ObliqueState>({ axis: 'axial', pos: 0.5, tiltA: 20, tiltB: 0 })
  const [selected, setSelected] = useState(-1)
  const [isolated, setIsolated] = useState(-1)
  const [hover, setHover] = useState<{ index: number; x: number; y: number }>({ index: -1, x: 0, y: 0 })
  const [viewPreset, setViewPreset] = useState<{ name: ViewPreset; seq: number }>({ name: 'anterior', seq: 0 })
  const [labelOpacity, setLabelOpacity] = useState(0.45)
  const [dragMode, setDragMode] = useState<'windowing' | 'pan' | 'crosshair'>('windowing')
  const [zoomSeq, setZoomSeq] = useState({ factor: 1, seq: 0 })
  const [showDownloads, setShowDownloads] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const [announce, setAnnounce] = useState('')
  // device groundwork: reference mode, review/approval, offline
  const [reference] = useState(() => new URLSearchParams(location.search).get('mode') === 'reference')
  // ANN-86 OR mode (?mode=or): full screen, large touch targets, minimal chrome, read-only
  const [orMode] = useState(() => new URLSearchParams(location.search).get('mode') === 'or')
  const [sharingOn, setSharingOn] = useState(false)
  const [record, setRecord] = useState<ReviewRecord | null>(null)
  const [version, setVersion] = useState<{ editsHash: string; versionHash: string } | null>(null)
  const [reviewer, setReviewerState] = useState<Reviewer | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem('ctv-reviewer') ?? 'null')
    } catch {
      return null
    }
  })
  const [reviewOpen, setReviewOpen] = useState(false)
  const [tool, setTool] = useState<'view' | 'erase'>('view')
  const [radiusMm, setRadiusMm] = useState(8)
  const [online, setOnline] = useState(navigator.onLine)
  const offlineKey = `ctv-offline:${base}`
  const [savedAt, setSavedAt] = useState<string | null>(() => {
    try {
      return localStorage.getItem(offlineKey)
    } catch {
      return null
    }
  })
  const [saveState, setSaveState] = useState<string | null>(null)
  const orientRef = useRef<HTMLDivElement>(null)
  // doctor tools (ANN-85): measurements, notes, bookmarked views and snapshots
  const modelApi = useRef<ModelApi | null>(null)
  const sliceApi = useRef<SliceApi | null>(null)
  const volumeApi = useRef<VolumeApi | null>(null)
  const shapesRef = useRef<Record<string, Shape2D[]>>({})
  const [dtool, setDtoolState] = useState<ActiveTool>(null)
  const [pending, setPendingState] = useState<Pending | null>(null)
  const pendingRef = useRef<Pending | null>(null)
  const [selectedItem, setSelectedItem] = useState<string | null>(null)
  const [noteAt, setNoteAt] = useState<Vec3 | null>(null)
  const restoreRef = useRef<{ state: ViewState; until: number; done: Set<string> } | null>(null)
  const [restoreSeq, setRestoreSeq] = useState(0)
  const captureRef = useRef<(() => unknown) | null>(null)
  const orientRef2 = useRef<HTMLDivElement>(null)
  const systemDark = useMedia('(prefers-color-scheme: dark)')
  const [themePref, setThemePref] = useState<'system' | 'light' | 'dark'>(() => {
    try {
      return (localStorage.getItem('ctv-theme') as 'light' | 'dark' | null) ?? 'system'
    } catch {
      return 'system'
    }
  })
  const dark = themePref === 'system' ? systemDark : themePref === 'dark'
  const reducedMotion = useMedia('(prefers-reduced-motion: reduce)')
  const narrow = useMedia('(max-width: 760px)')
  const coarse = useMedia('(pointer: coarse)')
  const lowPower = narrow || coarse

  useEffect(() => {
    document.documentElement.dataset.theme = dark || reference || orMode ? 'dark' : 'light'
  }, [dark, reference, orMode])

  useEffect(() => {
    if (!orMode && !reference) void sharingEnabled().then(setSharingOn)
  }, [orMode, reference])

  const applyManifest = useCallback(
    (m: Manifest) => {
      finalApplied.current = true
      setManifest(m)
      // the final model replaces a draft shown so far: its structure indices and load state no longer apply
      setDraft(null)
      setModelReady(false)
      setSelected(-1)
      setIsolated(-1)
      setHover({ index: -1, x: 0, y: 0 })
      setAnalysis(null)
      setAnalysisError(null)
      if (m.analysis?.file) {
        void loadAnalysis(base, m.analysis.file).then(setAnalysis).catch((e) => setAnalysisError(String(e?.message ?? e)))
      }
      if (!hasModel(m)) {
        // no 3D model (MR and other volume-only results): a volumetric series opens on the 3D volume, others on the slices
        const target: Tab = scanInfo(m, null).classification === 'volumetric' ? 'volume' : 'slices'
        setTab((cur) => {
          const next = cur === 'model' ? target : cur
          if (next === 'volume') setVolumeOpened(true)
          if (next === 'slices') setSlicesOpened(true)
          return next
        })
      }
      const s = normalise(m)
      setStructures(s)
      // the body surface (skin and fat) starts hidden so the anatomy inside is visible; one click shows it
      setStates(s.map((x) => ({ visible: !/^(body_|skin|subcutaneous_fat|torso_fat)/.test(x.id), opacity: defaultOpacity(x.material, x.id) })))
    },
    [base],
  )

  // manifest first, then the model; the CT preview loads in a worker alongside. An upload that is still
  // being segmented has only preview.json: open that in the 3D volume view and wait for the model.
  useEffect(() => {
    performance.mark('ctv-start')
    let live = true
    ;(async () => {
      let st: JobStatus | null = null
      // DW-2: the job status and the manifest are requested together (one round trip, not two); the manifest
      // is used only when the job is done (while it runs, result/manifest.json may be the mesher's unfinished file)
      const early = loadManifest(base).then(
        (m) => ({ m, e: null as unknown }),
        (e) => ({ m: null as Manifest | null, e: e as unknown }),
      )
      if (job) {
        st = await loadJob(job).catch(() => null)
        if (live) {
          setJobStatus(st)
          setJobChecked(true)
        }
      }
      let manifestError: unknown = null
      if (!st || st.state === 'done') {
        const { m, e } = await early
        if (m) {
          if (live) applyManifest(m)
          return
        }
        manifestError = e
      }
      try {
        const p = await loadPreview(base)
        if (!live) return
        setPreview(p)
        if (scanInfo(null, p).classification === '2d_multislice') {
          setTab('slices')
          setSlicesOpened(true)
        } else {
          setTab('volume')
          setVolumeOpened(true)
        }
      } catch (e) {
        // a job without a preview yet (queued, running, or failed early) is shown by the job panel, not as an error
        if (st && st.state !== 'done') return
        const err = (manifestError ?? e) as Error
        if (live) setError(String(err?.message ?? err))
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base])

  // follow the job until the 3D model is ready (or failed), then add it without reloading the page
  useEffect(() => {
    if (!job || manifest || !jobStatus || jobStatus.state === 'failed') return
    if (jobStatus.state === 'done') {
      if (!preview || manifestLoading.current) return
      manifestLoading.current = true
      loadManifest(base)
        .then((m) => {
          applyManifest(m)
          setAnnounce(draft ? COPY.modelReplacedDraft : COPY.modelArrived)
        })
        .catch((e) => setError(String(e?.message ?? e)))
      return
    }
    const t = setInterval(() => {
      loadJob(job)
        .then((st) => st && setJobStatus(st))
        .catch(() => undefined)
    }, 5000)
    return () => clearInterval(t)
  }, [job, manifest, preview, jobStatus, base, applyManifest, draft])

  // CPU draft bones (ANN-73): show the coarse model while the full-quality one is still being built
  const applyDraft = useCallback((d: Manifest) => {
    if (finalApplied.current) return // the final model arrived first
    setDraft(d)
    // no measurements on draft meshes: volumes, areas, QC distances and per-structure files are left out
    const s = normalise(d).map((x) => ({ ...x, volumeMl: null, areaCm2: null, qc: {}, files: {} }))
    setStructures(s)
    setStates(s.map((x) => ({ visible: !/^(body_|skin|subcutaneous_fat|torso_fat)/.test(x.id), opacity: defaultOpacity(x.material, x.id) })))
    setAnnounce(COPY.draftArrived)
  }, [])

  useEffect(() => {
    if (!job || manifest || draft || !jobStatus?.draft?.ready || jobStatus.state !== 'running' || draftLoading.current) return
    draftLoading.current = true
    loadDraft(base)
      .then(applyDraft)
      .catch(() => {
        draftLoading.current = false
      })
  }, [job, manifest, draft, jobStatus, base, applyDraft])

  // a job polled without a preview (opened while queued, or after a retry): open the preview once it is published
  useEffect(() => {
    // a finished job opens its manifest (first effect): loading the preview too would switch the tab after it
    if (!job || manifest || preview || !jobStatus?.preview?.ready || jobStatus.state === 'done' || previewLoading.current) return
    previewLoading.current = true
    loadPreview(base)
      .then((p) => {
        if (finalApplied.current) return
        setPreview(p)
        if (scanInfo(null, p).classification === '2d_multislice') {
          setTab('slices')
          setSlicesOpened(true)
        } else {
          setTab('volume')
          setVolumeOpened(true)
        }
      })
      .catch(() => {
        previewLoading.current = false
      })
  }, [job, manifest, preview, jobStatus, base])

  // ANN-82: reopen a case in the view it was last shown in (?view=, from the case library), once there is something
  // to show; afterwards every switch is remembered for the next time (PATCH /api/cases/{job}).
  const wantedView = useRef<LastView | null>(requestedView())
  const savedView = useRef<string | null>(null)
  useEffect(() => {
    // declared before the restore effect: it must not record the tab the page happened to open on
    if (!job || wantedView.current || !(manifest || preview || draft)) return
    if (savedView.current === null) {
      savedView.current = tab
      return
    }
    if (savedView.current === tab) return
    savedView.current = tab
    if (!shared) rememberView(job, tab)
  }, [tab, job, manifest, preview, draft])
  useEffect(() => {
    const v = wantedView.current
    if (!v) return
    if (v.startsWith('xray:')) {
      wantedView.current = null // the X-ray result reads it itself
      return
    }
    if (!manifest && !preview && !draft) return
    wantedView.current = null
    // no 3D model (yet, or in this case): keep the view the page chose (the 3D volume or the slices)
    if (v === 'model' && !draft && !(manifest && hasModel(manifest))) return
    setTab(v as Tab)
    if (v === 'volume') setVolumeOpened(true)
    if (v === 'slices') setSlicesOpened(true)
  }, [manifest, preview, draft])

  // the server removed the failed attempt's outputs: start the page again on the re-queued job
  const onRetried = useCallback(() => location.reload(), [])

  useEffect(() => {
    void registerSW()
    const on = () => setOnline(navigator.onLine)
    window.addEventListener('online', on)
    window.addEventListener('offline', on)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', on)
    }
  }, [])

  useEffect(() => {
    const u = new URL(location.href)
    if (reference) u.searchParams.set('mode', 'reference')
    else if (orMode) u.searchParams.set('mode', 'or')
    else u.searchParams.delete('mode')
    history.replaceState(null, '', u)
    if (reference || orMode) {
      setTool('view')
      setReviewOpen(false)
      setShowDownloads(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reference])

  // version of the result as delivered, then the review record for it
  useEffect(() => {
    if (!hasModel(manifest)) return
    // the light model goes first on the network; the hash needs the full one
    const { first, web } = manifest.combined
    ;(first ? detailGate.promise : Promise.resolve())
      .then(() => modelHash(join(base, 'manifest.json'), versioned(base, web, manifest.file_versions)))
      .then((h) => setRecord(loadRecord(h)))
      .catch(() => setRecord(null))
  }, [manifest, base])

  useEffect(() => {
    if (!record) return
    let live = true
    versionOf(record.modelHash, record.edits).then((v) => live && setVersion(v))
    return () => {
      live = false
    }
  }, [record])

  // the CT preview (for the slice on the cut) starts only once the full model is on
  // screen, so it never competes with the model for bandwidth
  useEffect(() => {
    if (!modelReady || !manifest || volume || (manifest.combined?.first && !detailDone)) return
    const prev = manifest.volumes?.ct_preview ?? manifest.volumes?.ct ?? 'ct.nii.gz'
    loadVolume(versioned(base, prev, manifest.file_versions), lowPower ? 192 : 256)
      .then(setVolume)
      .catch(() => setVolume(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelReady, manifest, detailDone])

  // a finer volume for the oblique view, only when asked for
  useEffect(() => {
    if (tab !== 'slices' || sliceMode !== 'oblique' || fullVolume || !manifest) return
    // capped at 512 voxels per axis either way: a large scan's display copy saves downloading the full volume
    loadVolume(versioned(base, manifest.volumes?.ct_preview ?? manifest.volumes?.ct ?? 'ct.nii.gz', manifest.file_versions), lowPower ? 256 : 512)
      .then(setFullVolume)
      .catch(() => undefined)
  }, [tab, sliceMode, fullVolume, manifest, base, lowPower])

  const onLoaded = useCallback((info: { ms: number; triangles: number }) => {
    setModelReady(true)
    mark('firstMeshFrame')
    performance.mark('ctv-model-ready')
    const total = performance.measure('ctv-load', 'ctv-start', 'ctv-model-ready').duration
    setLoadInfo({ ms: total, triangles: info.triangles })
    ;(window as unknown as { __ctv: unknown }).__ctv = { modelReadyMs: total, triangles: info.triangles }
    setAnnounce(COPY.modelLoaded)
  }, [])

  // the full model replaced the light one: the load line and the test hook report the final count
  const onDetail = useCallback((info: { triangles: number } | { error: string }) => {
    setDetailDone(true)
    if ('error' in info) return setDetailNote(COPY.detailFailed)
    setDetailNote(null)
    setLoadInfo((l) => (l ? { ...l, triangles: info.triangles } : l))
    const w = window as unknown as { __ctv?: Record<string, unknown> }
    w.__ctv = { ...w.__ctv, triangles: info.triangles, fullDetail: true }
  }, [])

  const onDraftLoaded = useCallback((info: { ms: number; triangles: number }) => {
    setModelReady(true)
    mark('firstMeshFrame')
    ;(window as unknown as { __ctvDraft: unknown }).__ctvDraft = { triangles: info.triangles }
  }, [])

  const onVolumeStatus = useCallback((s: { loading: boolean; error?: string; ms?: number }) => {
    setVolStatus(s)
    if (s.ms !== undefined) {
      // first rendered volume frame, in ms since the page started loading (tests and reports read this)
      ;(window as unknown as { __ctvVolume: unknown }).__ctvVolume = { readyMs: performance.now(), loadMs: s.ms }
    }
  }, [])

  const onSliceStatus = useCallback((s: { loading: boolean; error?: string }) => {
    setSliceStatus(s)
    if (!s.loading && !s.error) mark('slicesReady')
  }, [])

  const onPick = useCallback(
    (index: number) => {
      if (index < 0) {
        setIsolated(-1)
        setSelected(-1)
        return
      }
      setSelected(index)
      setIsolated((cur) => (cur === index ? -1 : index))
      setAnnounce(COPY.isolated(structures[index]?.name ?? ''))
    },
    [structures],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsolated(-1)
        setSelected(-1)
        setShowDownloads(false)
        setPanelOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const excluded = useMemo(() => new Set((record?.edits ?? []).filter((e) => e.kind === 'exclude').map((e) => e.structure)), [record])
  const effStates = useMemo(() => states.map((st, i) => (excluded.has(structures[i]?.id) ? { ...st, visible: false } : st)), [states, excluded, structures])
  const unitScale = manifest?.units === 'mm' ? 1 : 0.001
  const erasures = useMemo(
    () =>
      (record?.edits ?? [])
        .filter((e): e is Extract<Edit, { kind: 'erase' }> => e.kind === 'erase')
        .map((e) => ({ index: structures.findIndex((x) => x.id === e.structure), center: new THREE.Vector3(...e.center), radius: e.radiusMm * unitScale }))
        .filter((e) => e.index >= 0),
    [record, structures, unitScale],
  )
  const approved = !!record && isApproved(record, version?.versionHash ?? null)
  // ANN-86: a case shared with me is view-only (the server refuses any change; the UI offers none)
  const shared = jobStatus?.access === 'shared'
  const readOnly = reference || orMode || shared
  const canEdit = !!reviewer && !readOnly && !!record

  /** Change the record, recompute its version and log it; an old approval lapses. */
  const commit = useCallback(
    async (change: (r: ReviewRecord) => ReviewRecord, action: AuditEvent['action'], detail: string) => {
      if (!record) return
      const next = change(record)
      const v = await versionOf(next.modelHash, next.edits)
      const time = new Date().toISOString()
      const user = reviewer?.name ?? 'unknown'
      const audit = [...next.audit, { time, user, action, detail, versionHash: v.versionHash }]
      if (record.approval && next.approval && next.approval.versionHash !== v.versionHash && action !== 'revoke')
        audit.push({ time, user, action: 'invalidate', detail: 'models changed after approval', versionHash: v.versionHash })
      const saved = { ...next, audit }
      saveRecord(saved)
      setRecord(saved)
    },
    [record, reviewer],
  )
  const nameOf = (id: string) => structures.find((x) => x.id === id)?.name ?? id
  const addEdit = (e: Edit) =>
    commit((r) => ({ ...r, edits: [...r.edits, e] }), 'edit', e.kind === 'exclude' ? COPY.editExclude(nameOf(e.structure)) : COPY.editErase(nameOf(e.structure), e.radiusMm))
  const setReviewer = (r: Reviewer | null) => {
    setReviewerState(r)
    if (!r) setTool('view')
    try {
      if (r) sessionStorage.setItem('ctv-reviewer', JSON.stringify(r))
      else sessionStorage.removeItem('ctv-reviewer')
    } catch {
      /* storage unavailable */
    }
  }
  const onErase = useCallback(
    (index: number, p: THREE.Vector3) => {
      const s = structures[index]
      if (!s || !canEdit) return
      void addEdit({ kind: 'erase', structure: s.id, center: [p.x, p.y, p.z], radiusMm })
      setAnnounce(COPY.editErase(s.name, radiusMm))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [structures, canEdit, radiusMm, commit],
  )
  const doSaveOffline = async () => {
    if (!manifest) return
    const v = manifest.volumes ?? {}
    const files = ['manifest.json', ...(hasModel(manifest) ? [manifest.combined.web] : []), v.ct ?? 'ct.nii.gz', v.labels ?? 'labels.nii.gz', ...(v.ct_preview ? [v.ct_preview] : []), ...(v.labels_preview ? [v.labels_preview] : [])].map((f) => join(base, f))
    setSaveState(COPY.savingOffline(0, files.length))
    try {
      const progress = (d: number, t: number) => setSaveState(COPY.savingOffline(d, t))
      // an upload is pinned per signed-in user (DW-2 lib/pin.ts); a static sample folder is not user data
      if (deleteTarget) await pinCase(deleteTarget, { onProgress: progress })
      else await saveStaticOffline([...new Set([...offlineUrls(files), ...(await builtAssets())])], progress)
      const time = new Date().toISOString()
      setSavedAt(time)
      if (deleteTarget) setPinned(true)
      try {
        localStorage.setItem(offlineKey, time)
      } catch {
        /* storage unavailable */
      }
      setSaveState(COPY.savedOffline)
    } catch (err) {
      setSaveState(COPY.saveFailed((err as Error).message))
    }
  }

  // DW-2 "Pin for OR": keep this upload on the device so it opens with the network down
  const [pinned, setPinned] = useState(false)
  const [pinBusy, setPinBusy] = useState<string | null>(null)
  useEffect(() => {
    if (!deleteTarget) return
    void syncOwner().then(() => isPinned(deleteTarget).then(setPinned))
  }, [deleteTarget])
  const togglePin = async () => {
    if (!deleteTarget) return
    setPinBusy(COPY.pinning(0, 1))
    try {
      if (pinned) {
        await unpinCase(deleteTarget)
        setPinned(false)
        setAnnounce(COPY.unpinned)
      } else {
        await pinCase(deleteTarget, { onProgress: (d, t) => setPinBusy(COPY.pinning(d, t)) })
        setPinned(true)
        setAnnounce(COPY.pinned)
      }
      setPinBusy(null)
    } catch (e) {
      setPinBusy(COPY.pinFailed((e as Error).message))
    }
  }
  // remember opened uploads (prefetch source) and, once this case is on screen, prefetch the next ones
  const firstFrame = modelReady || (!!volStatus.ms && !volStatus.loading)
  useEffect(() => {
    const busy = (tab === 'volume' && !(volStatus.ms && !volStatus.loading) && !volStatus.error) || (tab === 'slices' && sliceStatus.loading && sliceMode !== 'oblique')
    if (modelReady && !busy) detailGate.open()
  }, [modelReady, tab, volStatus, sliceStatus, sliceMode, detailGate])
  // the slice viewer is the largest part of the app: fetch its code once the first view is on screen, not before
  useEffect(() => {
    if (firstFrame && (detailDone || !manifest?.combined?.first)) void import('./slices/SliceView').catch(() => undefined)
  }, [firstFrame, detailDone, manifest])
  useEffect(() => {
    if (!deleteTarget || !firstFrame) return
    rememberRecent(deleteTarget)
    prefetchWhenIdle(deleteTarget)
  }, [deleteTarget, firstFrame])

  const visibleList = useMemo(() => effStates.map((s) => s.visible), [effStates])
  const hovered = hover.index >= 0 ? structures[hover.index] : null
  const sel = selected >= 0 ? structures[selected] : null
  // DW-2: content-versioned URLs (immutable in the browser cache) when the server lists file hashes
  const fv = manifest?.file_versions ?? preview?.file_versions
  const ctUrl = manifest ? versioned(base, manifest.volumes?.ct_preview ?? manifest.volumes?.ct ?? 'ct.nii.gz', fv) : preview ? versioned(base, preview.volumes.ct_preview ?? preview.volumes.ct, fv) : ''
  // the 3D volume prefers the display-only block-averaged copy: a fraction of the download and GPU memory
  // (a volume-only manifest does not list the render copy the preview published: keep using it)
  const renderVols: { ct?: string; ct_render?: string; ct_preview?: string; ct_small?: string } | null = manifest
    ? { ...(preview?.volumes.ct_render ? { ct_render: preview.volumes.ct_render } : {}), ...(preview?.volumes.ct_small ? { ct_small: preview.volumes.ct_small } : {}), ...(manifest.volumes ?? {}) }
    : (preview?.volumes ?? null)
  const renderUrl = renderVols ? versioned(base, renderVols.ct_render ?? renderVols.ct_preview ?? renderVols.ct ?? 'ct.nii.gz', fv) : ''
  // DW-2 progressive volume: the small copy renders first, then the render volume replaces it
  const smallUrl = renderVols?.ct_small ? versioned(base, renderVols.ct_small, fv) : null
  const scan = useMemo(() => scanInfo(manifest, preview), [manifest, preview])
  const link = useLinkedPosition(manifest, preview)
  const volumeIsCT = scan.ct
  const modelOk = hasModel(manifest)
  // no model will come: a volume-only result, or a non-CT scan still in preview
  const noModel = scan.volumeOnly || (!manifest && !!preview && !scan.ct)
  const fromUpload = !!job || base.startsWith('/results/')
  // footer wording follows where the meshes come from; an upload still in preview will get ours
  const shapesFrom = manifest ? meshSource(manifest) : preview ? 'pipeline' : 'unknown'
  const modelFailed = !manifest && !noModel && jobStatus?.state === 'failed'
  // the draft is shown only while the final model is still being built
  const shownDraft = !manifest && !modelFailed && hasModel(draft) ? draft : null
  const meshManifest = manifest ?? shownDraft
  const meshBase = manifest ? base : join(base, DRAFT_DIR)
  const glbUrl = hasModel(meshManifest) ? versioned(meshBase, meshManifest.combined.web, meshManifest.file_versions) : null
  // (a draft is coarse already: it has no use for a lighter copy)
  const firstUrl = hasModel(manifest) && manifest.combined.first ? versioned(base, manifest.combined.first, manifest.file_versions) : null
  // DW-2: start downloading the model as soon as the manifest names it (the 3D view reads the same download)
  useEffect(() => {
    if (!glbUrl) return
    // with a light copy, only that one: the view fetches the full model once the light one is on screen
    fetchBuffer(firstUrl ?? glbUrl).catch(() => undefined)
  }, [glbUrl, firstUrl])
  // the full-quality pass failed: the draft's structures leave with it (the failure panel explains what happened)
  useEffect(() => {
    if (!modelFailed || !draft) return
    setDraft(null)
    setStructures([])
    setStates([])
    setSelected(-1)
    setIsolated(-1)
  }, [modelFailed, draft])
  // an upload job with nothing to show yet: waiting for the scan to be read, or failed before that
  const jobOnly = !!job && !manifest && !preview && !!jobStatus && jobStatus.state !== 'done'
  // volume-only results have no labels unless the manifest lists them
  const labelsFile = manifest ? (manifest.volumes?.labels_preview ?? manifest.volumes?.labels ?? (scan.volumeOnly ? null : 'labels.nii.gz')) : null
  const labelsUrl = labelsFile ? versioned(base, labelsFile, fv) : null

  // non-CT scans: contrast starts from the result's display window hints, or the data range once loaded
  const [autoWin, setAutoWin] = useState<WindowState | null>(null)
  const rangeKey = scan.range ? `${scan.range.low}:${scan.range.high}` : ''
  useEffect(() => {
    if (scan.ct) return
    const w = scan.range ? rangeWindow(scan.range) : { centre: NaN, width: NaN, preset: 'auto' as const }
    setAutoWin(scan.range ? w : null)
    setWin(w)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scan.ct, rangeKey])
  const onSliceWindow = useCallback((w: WindowState) => {
    if (w.preset === 'auto') setAutoWin((cur) => cur ?? w)
    setWin(w)
  }, [])

  // the simple build has no theme toggle (the viewer follows the system theme)
  void setThemePref

  const windowSelect = volumeIsCT ? (
    <label className="field">
      <span>{COPY.windowLabel}</span>
      <select
        value={win.preset}
        onChange={(e) => e.target.value !== 'custom' && setWin(preset(e.target.value as 'soft'))}
      >
        {WINDOW_PRESETS.map((p) => (
          <option key={p.name} value={p.name}>
            {p.label}
          </option>
        ))}
        {win.preset === 'custom' && <option value="custom">{COPY.windowCustom(win)}</option>}
      </select>
    </label>
  ) : (
    <label className="field">
      <span>{COPY.windowLabel}</span>
      <select value={win.preset === 'custom' ? 'custom' : 'auto'} onChange={(e) => e.target.value === 'auto' && autoWin && setWin(autoWin)}>
        <option value="auto">{COPY.windowAuto}</option>
        {win.preset === 'custom' && <option value="custom">{COPY.windowCustom(win)}</option>}
      </select>
    </label>
  )

  const warningsBanner =
    scan.warnings.length > 0 ? (
      <div className="scan-warnings" role="note" aria-label={COPY.scanWarnings} data-testid="scan-warnings">
        <ul>
          {scan.warnings.map((w, i) => (
            <li key={`${i}-${w}`}>{w}</li>
          ))}
        </ul>
      </div>
    ) : null

  // ------------------------------------------------------------------ doctor tools (ANN-85)
  // never in X-ray mode (ANN-67 C4): an X-ray result returns before any of this is rendered, and loads no workspace
  const isXray = manifest?.kind === 'xray_2d'
  const toolsAvailable = !isXray && !!(manifest || preview)
  const { ws, setWs, state: wsState } = useWorkspace(deleteTarget, toolsAvailable)
  const sliceToolsOk = tab === 'slices' && slicesOpened && !sliceStatus.loading && !sliceStatus.error && ['axial', 'coronal', 'sagittal', 'multi'].includes(sliceMode)
  const volumeToolsOk = volumeOpened && !volStatus.loading && !volStatus.error
  const toolsShown = toolsAvailable && (tab === 'model' ? modelOk : tab === 'slices' ? true : !!renderUrl)
  const canPlace = tab === 'model' ? modelOk && modelReady : tab === 'slices' ? sliceToolsOk : volumeToolsOk
  const caseLabel = TOOLS_COPY.caseLabel(((manifest?.study ?? preview?.study)?.study_hash ?? '').slice(0, 8) || 'sample')

  const setPending = (p: Pending | null) => {
    pendingRef.current = p
    setPendingState(p)
  }
  const setDtool = (t: ActiveTool) => {
    setDtoolState(t)
    setPending(null)
  }
  // a pending measurement belongs to the view it was started on
  useEffect(() => {
    pendingRef.current = null
    setPendingState(null)
  }, [tab, sliceMode])

  const onToolPick = (view: ToolView, hit: PickResult) => {
    if (!dtool || reference) return
    if (dtool === 'note') {
      setNoteAt(hit.lps)
      return
    }
    const prev = pendingRef.current
    const same = prev && prev.view === view && prev.kind === dtool && (view !== 'slices' || prev.plane === hit.plane)
    const points = same ? [...prev.points, hit.lps] : [hit.lps]
    if (points.length < POINTS[dtool]) {
      setPending({ kind: dtool, view, points, plane: hit.plane })
      return
    }
    setPending(null)
    if (ws.measurements.length >= LIMITS.measurements) return
    const m = { id: newId('m'), kind: dtool, view, points, ...(view === 'slices' && hit.plane !== undefined ? { plane: hit.plane } : {}), label: '' }
    setWs((w) => ({ ...w, measurements: [...w.measurements, m] }))
    setSelectedItem(m.id)
    setAnnounce(TOOLS_COPY.added(formatValue(dtool, measureValue(dtool, points))))
  }
  const onToolMove = (id: string, index: number, hit: PickResult) => {
    if (reference) return
    setWs((w) => ({
      ...w,
      measurements: w.measurements.map((m) => (m.id === id && (m.view !== 'slices' || m.plane === hit.plane) ? { ...m, points: m.points.map((q, i) => (i === index ? hit.lps : q)) } : m)),
    }))
  }
  const addNote = (text: string | null) => {
    const at = noteAt
    setNoteAt(null)
    if (!text || !at || ws.annotations.length >= LIMITS.annotations) return
    const a = { id: newId('a'), lps: at, text: text.slice(0, LIMITS.text) }
    setWs((w) => ({ ...w, annotations: [...w.annotations, a] }))
    setSelectedItem(a.id)
    link.fromNote(at)
    setAnnounce(TOOLS_COPY.added(TOOLS_COPY.note))
  }
  const removeItem = (id: string) => {
    setWs((w) => ({ ...w, measurements: w.measurements.filter((m) => m.id !== id), annotations: w.annotations.filter((a) => a.id !== id), bookmarks: w.bookmarks.filter((b) => b.id !== id) }))
    if (selectedItem === id) setSelectedItem(null)
  }
  /** Bring a point into view: the slices move there (and the model marker, through the linked position). */
  const goTo = (view: ToolView | null, lps: Vec3) => {
    if (view) {
      setTab(view)
      if (view === 'slices') setSlicesOpened(true)
      if (view === 'volume') setVolumeOpened(true)
    }
    if (link.enabled) link.fromNote(lps)
    else sliceApi.current?.setCrosshair(lps)
    if (narrow) setPanelOpen(false)
  }
  const captureView = (): ViewState => {
    const finiteWin = Number.isFinite(win.centre) && Number.isFinite(win.width)
    const vc = volumeApi.current?.getCamera()
    return {
      tab,
      sliceMode,
      crosshair: sliceApi.current?.getCrosshair() ?? link.point?.lps ?? null,
      ...(finiteWin ? { window: { centre: win.centre, width: win.width, preset: win.preset } } : {}),
      visible: structures.filter((_, i) => effStates[i]?.visible).map((x) => x.id),
      ...(modelApi.current ? { camera: modelApi.current.getCamera() } : {}),
      ...(vc ? { volume: { ...vc, preset: volPreset } } : {}),
    }
  }
  captureRef.current = captureView
  const addBookmark = (name: string) => {
    if (ws.bookmarks.length >= LIMITS.bookmarks) return
    const b: Bookmark = { id: newId('b'), name: name.slice(0, LIMITS.name), state: captureView() }
    setWs((w) => ({ ...w, bookmarks: [...w.bookmarks, b] }))
    setAnnounce(TOOLS_COPY.added(name))
  }
  const restoreView = (b: Bookmark) => {
    const s = b.state
    setDtool(null)
    setTab(s.tab)
    if (s.tab === 'slices') setSlicesOpened(true)
    if (s.tab === 'volume') setVolumeOpened(true)
    if (s.sliceMode) setSliceMode(s.sliceMode as SliceMode)
    if (s.window && Number.isFinite(s.window.centre) && Number.isFinite(s.window.width) && s.window.width > 0) setWin({ centre: s.window.centre, width: s.window.width, preset: s.window.preset as WindowState['preset'] })
    if (s.visible) {
      const vis = new Set(s.visible)
      setIsolated(-1)
      setStates((prev) => prev.map((st, i) => ({ ...st, visible: vis.has(structures[i]?.id) })))
    }
    if (s.volume?.preset && VOLUME_PRESETS.some((x) => x.name === s.volume!.preset)) setVolPreset(s.volume.preset as VolumePresetName)
    restoreRef.current = { state: s, until: performance.now() + 10_000, done: new Set() }
    setRestoreSeq((n) => n + 1)
    if (narrow) setPanelOpen(false)
    setAnnounce(TOOLS_COPY.restored(b.name))
  }
  // cameras and slice positions are applied once each view is ready (a view may mount only now)
  useEffect(() => {
    if (!restoreSeq) return
    let raf = 0
    const tick = () => {
      const r = restoreRef.current
      if (!r || performance.now() > r.until) return
      const s = r.state
      if (s.camera && !r.done.has('camera') && modelApi.current) {
        modelApi.current.setCamera(s.camera)
        r.done.add('camera')
      }
      if (s.volume && !r.done.has('volume') && volumeApi.current) {
        volumeApi.current.setCamera(s.volume)
        r.done.add('volume')
      }
      if (s.crosshair && !r.done.has('crosshair') && sliceApi.current) {
        sliceApi.current.setCrosshair(s.crosshair)
        r.done.add('crosshair')
      }
      const want = (s.camera && modelOk ? 1 : 0) + (s.volume ? 1 : 0) + (s.crosshair ? 1 : 0)
      if (r.done.size < want) raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [restoreSeq, modelOk])
  const doSnapshot = async () => {
    const ad = tab === 'model' ? (modelReady ? modelApi.current : null) : tab === 'slices' ? (sliceMode === 'oblique' ? null : sliceApi.current) : volumeApi.current
    if (!ad) return
    const c = snapshotCanvas(ad, shapesRef.current[tab] ?? [], caseLabel)
    if (!c) return
    await download(c, fileName(caseLabel))
    setAnnounce(TOOLS_COPY.snapshotSaved)
  }
  // read-only test hook: the workspace as saved
  useEffect(() => {
    ;(window as unknown as { __ctvTools?: unknown }).__ctvTools = { ws, tool: dtool, pending, state: wsState, view: () => captureRef.current?.() }
  }, [ws, dtool, pending, wsState])

  const toolOverlay = (view: ToolView, active: boolean, adapter: React.RefObject<ModelApi | SliceApi | VolumeApi | null>, place: boolean) => (
    <ToolOverlay
      view={view}
      active={active}
      adapter={adapter}
      measurements={ws.measurements}
      annotations={ws.annotations}
      pending={pending}
      selected={selectedItem}
      tool={dtool}
      canPlace={place && active}
      editable={!reference}
      onPick={onToolPick}
      onMove={onToolMove}
      onSelect={setSelectedItem}
      shapes={shapesRef}
    />
  )

  // ANN-30: once deleted, nothing of the upload is shown again
  if (deletedAt) return <Deleted deletedAt={deletedAt} />

  // a single X-ray (ANN-65): a 2D image only; none of the 3D views apply
  if (manifest?.kind === 'xray_2d') return <XrayResult base={base} manifest={manifest} job={job ?? deleteTarget} onDeleted={shared ? undefined : onDeleted} caseJob={shared ? null : job} />
  // an X-ray upload: its failure page and its loading state use the X-ray frame, never the CT viewer's (Demo 003)
  if (job && !manifest && isXrayJob(jobStatus)) {
    if (jobStatus!.state === 'failed') return <XrayFailed job={job} status={jobStatus!} onDeleted={onDeleted} onRetried={onRetried} />
    if (!error) return <XrayOpening job={job} onDeleted={onDeleted} />
  }
  if (!jobChecked) return <div className="boot" role="status" aria-busy="true" data-testid="job-checking" />

  const orTab = (t: Tab) => {
    setTab(t)
    if (t === 'volume') setVolumeOpened(true)
    if (t === 'slices') setSlicesOpened(true)
  }
  const exitOrUrl = (() => {
    const u = new URL(location.href)
    u.searchParams.delete('mode')
    return u.pathname + u.search
  })()

  return (
    <div className={`app simple ${panelOpen ? 'panel-open' : ''} ${reference ? 'reference' : ''} ${orMode ? 'or-mode' : ''} ${reviewOpen ? 'review-open' : ''}`}>
      <a className="skip" href="#main">
        {COPY.skip}
      </a>
      <StatusBar
        study={manifest?.study ?? preview?.study ?? null}
        versionHash={version?.versionHash ?? null}
        approval={record?.approval ?? null}
        approved={approved}
        reference={reference}
        offline={{ online, savedAt }}
        onOpenReview={readOnly ? undefined : () => setReviewOpen(true)}
        processing={manifest?.processing}
      />
      {orMode && <OrBar tab={tab} onTab={orTab} job={deleteTarget} online={online} exitUrl={exitOrUrl} />}
      {shared && <SharedBanner />}
      <header className="topbar">
        <div className="brand">
          <span className="brand-name">{COPY.product}</span>
        </div>
        <nav className="tabs" role="tablist" aria-label={COPY.viewsLabel}>
          <button role="tab" aria-selected={tab === 'model'} aria-controls="main" onClick={() => {
            timeViewSwitch(tab, 'model')
            setTab('model')
          }}>
            {COPY.tabModel}
          </button>
          <button
            role="tab"
            aria-selected={tab === 'slices'}
            aria-controls="main"
            onClick={() => {
              timeViewSwitch(tab, 'slices')
              setTab('slices')
              setSlicesOpened(true)
            }}
          >
            {volumeIsCT ? COPY.tabSlices : COPY.tabSlicesScan}
          </button>
          <button
            role="tab"
            aria-selected={tab === 'volume'}
            aria-controls="main"
            onClick={() => {
              timeViewSwitch(tab, 'volume')
              setTab('volume')
              setVolumeOpened(true)
            }}
          >
            {COPY.tabVolume}
          </button>
        </nav>
        <div className="top-actions">
          <button className="ghost panel-toggle" aria-expanded={panelOpen} aria-controls="sidebar" onClick={() => setPanelOpen((v) => !v)}>
            {COPY.structures}
          </button>
          {sharingOn && deleteTarget && !readOnly && jobStatus?.access === 'owner' && jobStatus.state === 'done' && <ShareDialog job={deleteTarget} />}
          {modelOk && !reference && !orMode && (
            <a className="my-cases" href={explainUrl(location.href)} data-testid="explain-link">
              {EXPLAIN.open}
            </a>
          )}
          {!reference && (
            <button className="ghost" onClick={() => setShowDownloads(true)} disabled={!modelOk}>
              {COPY.downloads}
            </button>
          )}
          {deleteTarget && !readOnly && (manifest || preview) && (
            <button className="ghost" onClick={() => void togglePin()} aria-pressed={pinned} disabled={!!pinBusy && !pinBusy.startsWith(COPY.pinFailedPrefix)} title={COPY.pinTitle} data-testid="pin-case">
              {pinned ? COPY.unpinButton : COPY.pinButton}
            </button>
          )}
          {pinBusy && (
            <span className="pin-status" role="status" data-testid="pin-status">
              {pinBusy}
            </span>
          )}
          {deleteTarget && !readOnly && <DeleteJob job={deleteTarget} onDeleted={onDeleted} />}
          {job && (
            <a className="ghost my-cases" href="/">
              My cases
            </a>
          )}
          <a className="new-scan" href="/?upload=1">
            New scan
          </a>
        </div>
      </header>
      {reference && (
        <div className="ref-bar" role="region" aria-label={COPY.referenceMode}>
          <span>{COPY.referenceIntro}</span>
          <button onClick={doSaveOffline} disabled={!manifest || !!saveState?.startsWith('Saving')}>
            {COPY.saveOffline}
          </button>
          {saveState && <span role="status">{saveState}</span>}
        </div>
      )}

      <aside id="sidebar" className="sidebar" aria-label={COPY.structures}>
        {toolsAvailable && (
          <ToolsPanel
            ws={ws}
            editable={!reference}
            selected={selectedItem}
            onGoMeasurement={(m) => {
              setSelectedItem(m.id)
              goTo(m.view, m.points[m.kind === 'angle' ? 1 : 0])
            }}
            onGoNote={(a) => {
              setSelectedItem(a.id)
              goTo(null, a.lps)
            }}
            onRestore={restoreView}
            onRemove={removeItem}
          />
        )}
        <ProcessingReport report={manifest?.processing} volumeOnly={scan.volumeOnly} />
        {noModel ? (
          <p className="source-note" role="note">
            {COPY.noModelSidebar}
          </p>
        ) : (
          !manifest &&
          preview && (
            <p className="source-note" role="note">
              {modelFailed ? COPY.modelFailed : shownDraft ? COPY.draftLabel : COPY.modelPendingSidebar}
            </p>
          )
        )}
        {manifest?.source?.segmentation_kind && (
          <p className="source-note" role="note">
            {manifest.source.segmentation_kind}
          </p>
        )}
        <FindingsPanel
          analysis={analysis}
          error={analysisError}
          onOpenEvidence={(pointLpsMm) => {
            setFindingFocus(pointLpsMm)
            setSliceMode('multi')
            setSlicesOpened(true)
            setTab('slices')
            if (narrow) setPanelOpen(false)
          }}
        />
        {structures.length > 0 && (
          <StructureList
            structures={structures}
            states={effStates}
            excluded={excluded}
            readOnly={readOnly}
            selected={selected}
            onToggle={(i) => setStates((p) => p.map((s, k) => (k === i ? { ...s, visible: !s.visible } : s)))}
            onOpacity={(i, o) => setStates((p) => p.map((s, k) => (k === i ? { ...s, opacity: o } : s)))}
            onSetMany={(idx, visible) => setStates((p) => p.map((s, k) => (idx.includes(k) ? { ...s, visible } : s)))}
            onShowOnly={(idx) => {
              setIsolated(-1)
              setStates((p) => p.map((s, k) => ({ ...s, visible: idx === null || idx.includes(k) })))
            }}
            onSelect={(i) => {
              setSelected(i)
              setIsolated(-1)
              if (narrow) setPanelOpen(false)
            }}
            onIsolate={(i) => {
              setSelected(i)
              setIsolated(i)
              setTab('model')
              if (narrow) setPanelOpen(false)
            }}
          />
        )}
      </aside>

      <main id="main" className="main" tabIndex={-1}>
        {toolsShown && (
          <ToolsBar
            tool={dtool}
            onTool={setDtool}
            canPlace={canPlace}
            editable={!reference}
            step={pending && pending.view === tab ? pending.points.length : 0}
            saveState={wsState}
            bookmarkCount={ws.bookmarks.length}
            onBookmark={addBookmark}
            onSnapshot={() => void doSnapshot()}
            noteAt={!!noteAt}
            onNote={addNote}
          />
        )}
        {error && (
          <div className="error" role="alert">
            <strong>{COPY.errorTitle}</strong> {error}
          </div>
        )}

        <section className={`view model-view ${tab === 'model' ? '' : 'hidden'}`} aria-label={COPY.tabModel}>
          {(modelOk || shownDraft) && (
            <div className="toolbar" role="toolbar" aria-label={COPY.viewToolbar}>
              <div className="group" role="group" aria-label={COPY.cameraLabel}>
                {PRESETS.map((p) => (
                  <button
                    key={p.name}
                    onClick={() => setViewPreset((v) => ({ name: p.name, seq: v.seq + 1 }))}
                    title={COPY.presetTitle(p.label)}
                    aria-label={COPY.presetTitle(p.label)}
                    aria-pressed={viewPreset.name === p.name && viewPreset.seq > 0}
                  >
                    <span className="long">{p.label}</span>
                    <span className="short" aria-hidden="true">
                      {p.short}
                    </span>
                  </button>
                ))}
              </div>
              {modelOk && (<>
              <div className="group" role="group" aria-label={COPY.cutLabel}>
                <span className="group-label">{COPY.cutLabel}</span>
                {(['off', 'plane', 'box'] as const).map((m) => (
                  <button key={m} aria-pressed={clip.mode === m} onClick={() => setClip((c) => ({ ...c, mode: m }))}>
                    {COPY.cutMode[m]}
                  </button>
                ))}
              </div>
              </>)}
            </div>
          )}

          {modelOk && clip.mode !== 'off' && (
            <div className="cut-panel" role="group" aria-label={COPY.cutSettings}>
              {clip.mode === 'plane' && (
                <>
                  <label className="field">
                    <span>{COPY.orientation}</span>
                    <select value={clip.axis} onChange={(e) => setClip((c) => ({ ...c, axis: e.target.value as ClipState['axis'] }))}>
                      <option value="axial">{COPY.axial}</option>
                      <option value="coronal">{COPY.coronal}</option>
                      <option value="sagittal">{COPY.sagittal}</option>
                    </select>
                  </label>
                  <Range label={COPY.position} value={clip.pos} min={0} max={1} step={0.005} onChange={(v) => setClip((c) => ({ ...c, pos: v }))} fmt={(v) => `${Math.round(v * 100)}%`} />
                  <Range label={COPY.tilt1} value={clip.tiltA} min={-60} max={60} step={1} onChange={(v) => setClip((c) => ({ ...c, tiltA: v }))} fmt={(v) => `${v}°`} />
                  <Range label={COPY.tilt2} value={clip.tiltB} min={-60} max={60} step={1} onChange={(v) => setClip((c) => ({ ...c, tiltB: v }))} fmt={(v) => `${v}°`} />
                  <button aria-pressed={clip.flip} onClick={() => setClip((c) => ({ ...c, flip: !c.flip }))}>
                    {COPY.flip}
                  </button>
                </>
              )}
              {clip.mode === 'box' &&
                (['x', 'y', 'z'] as const).map((ax) => (
                  <div key={ax} className="pair">
                    <Range label={COPY.boxAxis[ax][0]} value={clip.box[ax][0]} min={0} max={1} step={0.005} onChange={(v) => setClip((c) => ({ ...c, box: { ...c.box, [ax]: [Math.min(v, c.box[ax][1] - 0.02), c.box[ax][1]] } }))} fmt={(v) => `${Math.round(v * 100)}%`} />
                    <Range label={COPY.boxAxis[ax][1]} value={clip.box[ax][1]} min={0} max={1} step={0.005} onChange={(v) => setClip((c) => ({ ...c, box: { ...c.box, [ax]: [c.box[ax][0], Math.max(v, c.box[ax][0] + 0.02)] } }))} fmt={(v) => `${Math.round(v * 100)}%`} />
                  </div>
                ))}
              <Range label={COPY.ctOnCut} value={ctOpacity} min={0} max={1} step={0.01} onChange={setCtOpacity} fmt={(v) => (v < 0.01 ? COPY.off : `${Math.round(v * 100)}%`)} />
              {windowSelect}
              {!volume && <span className="hint">{COPY.ctLoading}</span>}
            </div>
          )}

          <div className="canvas-wrap" data-testid="model-canvas" tabIndex={0} role="img" aria-roledescription={COPY.canvasRole} aria-label={COPY.canvasLabel}>
            {hasModel(meshManifest) && (
              <Suspense fallback={null}>
                <ModelView
                  key={manifest ? 'final' : 'draft'}
                  glbUrl={glbUrl!}
                  firstUrl={firstUrl}
                  detailGate={detailGate.promise}
                  structures={structures}
                  states={effStates}
                  volume={volume}
                  lpsToGltf={meshManifest.lps_to_gltf}
                  clip={modelOk ? clip : DEFAULT_CLIP}
                  window={win}
                  ctOpacity={ctOpacity}
                  isolated={isolated}
                  selected={selected}
                  preset={viewPreset}
                  dark={dark || reference}
                  reducedMotion={reducedMotion}
                  lowPower={lowPower}
                  onLoaded={modelOk ? onLoaded : onDraftLoaded}
                  onDetail={modelOk ? onDetail : undefined}
                  onError={setError}
                  onHover={(index, x, y) => setHover({ index, x, y })}
                  onPick={onPick}
                  onBounds={setBounds}
                  tool={canEdit ? tool : 'view'}
                  onErase={onErase}
                  erasures={erasures}
                  hoverEnabled={!reference}
                  orientEl={orientRef}
                  toolActive={modelOk && !!dtool}
                  apiRef={modelOk ? modelApi : undefined}
                  onLocate={modelOk && link.enabled ? (pt) => link.fromModel([pt.x, pt.y, pt.z]) : undefined}
                  marker={modelOk ? link.gltf : null}
                />
              </Suspense>
            )}
            <OrientationMarkers ref={orientRef} />
            {orMode && <p className="or-gestures">{CARE.orGestures}</p>}
            {modelOk && modelReady && <PositionReadout link={link} />}
            {modelOk && toolOverlay('model', tab === 'model' && modelReady, modelApi, modelReady)}
            {(modelOk || shownDraft) && !modelReady && !error && (
              <div className="loading" role="status">
                <span className="spinner" aria-hidden="true" />
                {COPY.loadingModel}
              </div>
            )}
            {detailNote && modelReady && (
              <div className="draft-label" role="status" data-testid="detail-failed">
                {detailNote}
              </div>
            )}
            {noModel && (
              <div className="model-pending" role="status" data-testid="model-none">
                <p className="mp-title">{COPY.noModel}</p>
                <p>{COPY.noModelNote}</p>
                <button
                  onClick={() => {
                    setTab('volume')
                    setVolumeOpened(true)
                  }}
                >
                  {COPY.tabVolume}
                </button>
              </div>
            )}
            {shownDraft && (
              <div className="draft-label" role="status" data-testid="draft-label">
                {COPY.draftLabel}
              </div>
            )}
            {!manifest && preview && !noModel && !shownDraft && (
              <div className={`model-pending ${modelFailed ? 'failed' : ''}`} role="status" aria-live="polite" data-testid="model-pending">
                {!modelFailed && <span className="spinner" aria-hidden="true" />}
                {modelFailed && job && jobStatus ? (
                  <JobFailed job={job} status={jobStatus} title={COPY.modelFailed} note={COPY.modelFailedNote} onRetried={onRetried} />
                ) : (
                  <>
                    <p className="mp-title">{COPY.modelPending}</p>
                    {jobStatus?.step && COPY.modelPendingStep[jobStatus.step] && <p className="mp-step">{COPY.modelPendingStep[jobStatus.step]}</p>}
                    <p>{COPY.modelPendingNote}</p>
                  </>
                )}
                <button
                  onClick={() => {
                    setTab('volume')
                    setVolumeOpened(true)
                  }}
                >
                  {COPY.tabVolume}
                </button>
              </div>
            )}
            {jobOnly && job && jobStatus && (
              <div className={`model-pending ${jobStatus.state === 'failed' ? 'failed' : ''}`} role="status" aria-live="polite" data-testid="job-state">
                {jobStatus.state === 'failed' ? (
                  <JobFailed job={job} status={jobStatus} onRetried={onRetried} />
                ) : (
                  <>
                    <span className="spinner" aria-hidden="true" />
                    <p className="mp-title">{COPY.jobWaiting}</p>
                    {COPY.modelPendingStep[jobStatus.step] && <p className="mp-step">{COPY.modelPendingStep[jobStatus.step]}</p>}
                    <p>{COPY.jobWaitingNote}</p>
                  </>
                )}
              </div>
            )}
            {hovered && hover.index !== selected && !reference && (
              <div className="tooltip" style={{ left: hover.x + 14, top: hover.y + 14 }} role="tooltip">
                <StructureFacts s={hovered} compact />
              </div>
            )}
            {isolated >= 0 && (
              <div className="isolate-bar" role="status">
                {COPY.isolatedBar(structures[isolated]?.name ?? '')}
                <button onClick={() => setIsolated(-1)}>{COPY.showAll}</button>
              </div>
            )}
            {sel && (
              <div className="info-card" aria-live="polite">
                <button className="close" aria-label={COPY.close} onClick={() => { setSelected(-1); setIsolated(-1) }}>
                  ×
                </button>
                <StructureFacts s={sel} />
                <div className="card-actions">
                  <button onClick={() => setIsolated((c) => (c === selected ? -1 : selected))} aria-pressed={isolated === selected}>
                    {isolated === selected ? COPY.showAll : COPY.isolate}
                  </button>
                  {canEdit && (
                    <button
                      onClick={() => {
                        const i = record!.edits.findIndex((e) => e.kind === 'exclude' && e.structure === sel.id)
                        if (i >= 0) void commit((r) => ({ ...r, edits: r.edits.filter((_, k) => k !== i) }), 'undo', COPY.editExclude(sel.name))
                        else void addEdit({ kind: 'exclude', structure: sel.id, reason: 'reviewer' })
                      }}
                    >
                      {excluded.has(sel.id) ? COPY.include : COPY.exclude}
                    </button>
                  )}
                  {!reference && modelOk && <FileLinks s={sel} base={base} />}
                </div>
              </div>
            )}
          </div>
        </section>

        <section className={`view volume-view ${tab === 'volume' ? '' : 'hidden'}`} aria-label={COPY.tabVolume}>
          <div className="toolbar" role="toolbar" aria-label={COPY.volumeToolbar}>
            <div className="group" role="group" aria-label={COPY.cameraLabel}>
              {PRESETS.map((p) => (
                <button
                  key={p.name}
                  onClick={() => setVolView((v) => ({ name: p.name, seq: v.seq + 1 }))}
                  title={COPY.presetTitle(p.label)}
                  aria-label={COPY.presetTitle(p.label)}
                  aria-pressed={volView.name === p.name && volView.seq > 0}
                >
                  <span className="long">{p.label}</span>
                  <span className="short" aria-hidden="true">
                    {p.short}
                  </span>
                </button>
              ))}
            </div>
            {volumeIsCT && (
              <div className="group" role="group" aria-label={COPY.volumeShow}>
                <span className="group-label">{COPY.volumeShow}</span>
                {VOLUME_PRESETS.map((p) => (
                  <button key={p.name} aria-pressed={volPreset === p.name} onClick={() => setVolPreset(p.name)}>
                    {p.label}
                  </button>
                ))}
              </div>
            )}
            <div className="group" role="group" aria-label={COPY.cutLabel}>
              <span className="group-label">{COPY.cutLabel}</span>
              {(['off', 'plane'] as const).map((m) => (
                <button key={m} aria-pressed={volClip.on === (m === 'plane')} onClick={() => setVolClip((c) => ({ ...c, on: m === 'plane' }))}>
                  {COPY.cutMode[m]}
                </button>
              ))}
            </div>
            <div className="group">
              <button aria-label={COPY.zoomIn} title={COPY.zoomIn} onClick={() => setVolZoom((z) => ({ factor: 1.25, seq: z.seq + 1 }))}>
                +
              </button>
              <button aria-label={COPY.zoomOut} title={COPY.zoomOut} onClick={() => setVolZoom((z) => ({ factor: 0.8, seq: z.seq + 1 }))}>
                −
              </button>
              <button
                onClick={() => {
                  setVolZoom((z) => ({ factor: 0, seq: z.seq + 1 }))
                  setVolView((v) => ({ name: 'anterior', seq: v.seq + 1 }))
                }}
              >
                {COPY.reset}
              </button>
            </div>
          </div>
          {warningsBanner}
          {volClip.on && (
            <div className="cut-panel" role="group" aria-label={COPY.cutSettings}>
              <Range label={COPY.cutDepth} value={volClip.depth} min={-0.9} max={0.9} step={0.01} onChange={(v) => setVolClip((c) => ({ ...c, depth: v }))} fmt={(v) => `${Math.round(((v + 0.9) / 1.8) * 100)}%`} />
              <Range label={COPY.cutAngle} value={volClip.azimuth} min={0} max={359} step={1} onChange={(v) => setVolClip((c) => ({ ...c, azimuth: v }))} fmt={(v) => `${v}°`} />
              <Range label={COPY.cutTilt} value={volClip.elevation} min={-90} max={90} step={1} onChange={(v) => setVolClip((c) => ({ ...c, elevation: v }))} fmt={(v) => `${v}°`} />
            </div>
          )}
          <div className="canvas-wrap slice-wrap" data-testid="volume-canvas" role="img" aria-label={COPY.volumeCanvasLabel}>
            {volumeOpened && renderUrl && (
              <Suspense fallback={null}>
                <VolumeView
                  url={renderUrl}
                  smallUrl={smallUrl}
                  ct={volumeIsCT}
                  range={scan.range}
                  preset={volPreset}
                  clip={volClip}
                  view={volView}
                  zoomSeq={volZoom}
                  dark={dark}
                  markerLps={link.point?.lps ?? null}
                  onStatus={onVolumeStatus}
                  apiRef={volumeApi}
                />
              </Suspense>
            )}
            <div className="volume-caption" role="note">
              <strong>{fromUpload ? COPY.volumeSource : COPY.volumeSourceSample}</strong>
              <span>{volumeIsCT ? COPY.volumeSourceNote : COPY.volumeSourceNoteSignal}</span>
              {volumeIsCT && volPreset === 'metal' && <span data-testid="volume-metal-note">{COPY.volumeMetalNote}</span>}
            </div>
            {volStatus.loading && (
              <div className="loading" role="status">
                <span className="spinner" aria-hidden="true" />
                {COPY.loadingVolume}
              </div>
            )}
            {volStatus.error && (
              <div className="error" role="alert">
                {volStatus.error}
              </div>
            )}
            <p className="slice-hint">{COPY.volumeHint}</p>
            <PositionReadout link={link} />
            {volumeOpened && renderUrl && toolOverlay('volume', tab === 'volume', volumeApi, volumeToolsOk)}
          </div>
        </section>

        <section className={`view slice-view ${tab === 'slices' ? '' : 'hidden'}`} aria-label={COPY.tabSlices}>
          <div className="toolbar" role="toolbar" aria-label={COPY.sliceToolbar}>
            <div className="group" role="group" aria-label={COPY.layoutLabel}>
              {(['axial', 'coronal', 'sagittal', 'multi', 'oblique', 'render'] as SliceMode[]).map((m) => (
                <button key={m} aria-pressed={sliceMode === m} onClick={() => setSliceMode(m)} disabled={m === 'oblique' && !modelOk}>
                  {COPY.sliceMode[m]}
                </button>
              ))}
            </div>
            <div className="group" role="group" aria-label={COPY.dragLabel}>
              <span className="group-label">{COPY.dragLabel}</span>
              {(['windowing', 'pan', 'crosshair'] as const).map((m) => (
                <button key={m} aria-pressed={dragMode === m} onClick={() => setDragMode(m)} disabled={sliceMode === 'oblique'}>
                  {COPY.drag[m]}
                </button>
              ))}
              <button aria-label={COPY.zoomIn} title={COPY.zoomIn} onClick={() => setZoomSeq((z) => ({ factor: 1.25, seq: z.seq + 1 }))} disabled={sliceMode === 'oblique'}>
                +
              </button>
              <button aria-label={COPY.zoomOut} title={COPY.zoomOut} onClick={() => setZoomSeq((z) => ({ factor: 0.8, seq: z.seq + 1 }))} disabled={sliceMode === 'oblique'}>
                −
              </button>
              <button onClick={() => setZoomSeq((z) => ({ factor: 0, seq: z.seq + 1 }))} disabled={sliceMode === 'oblique'}>
                {COPY.reset}
              </button>
            </div>
            <div className="group">
              {windowSelect}
              {labelsUrl && <Range label={COPY.labelOverlay} value={labelOpacity} min={0} max={1} step={0.05} onChange={setLabelOpacity} fmt={(v) => (v < 0.01 ? COPY.off : `${Math.round(v * 100)}%`)} />}
            </div>
          </div>
          {warningsBanner}
          {sliceMode === 'oblique' && (
            <div className="cut-panel" role="group" aria-label={COPY.obliqueSettings}>
              <label className="field">
                <span>{COPY.startFrom}</span>
                <select value={oblique.axis} onChange={(e) => setOblique((o) => ({ ...o, axis: e.target.value as ObliqueState['axis'] }))}>
                  <option value="axial">{COPY.axial}</option>
                  <option value="coronal">{COPY.coronal}</option>
                  <option value="sagittal">{COPY.sagittal}</option>
                </select>
              </label>
              <Range label={COPY.position} value={oblique.pos} min={0} max={1} step={0.005} onChange={(v) => setOblique((o) => ({ ...o, pos: v }))} fmt={(v) => `${Math.round(v * 100)}%`} />
              <Range label={COPY.tilt1} value={oblique.tiltA} min={-80} max={80} step={1} onChange={(v) => setOblique((o) => ({ ...o, tiltA: v }))} fmt={(v) => `${v}°`} />
              <Range label={COPY.tilt2} value={oblique.tiltB} min={-80} max={80} step={1} onChange={(v) => setOblique((o) => ({ ...o, tiltB: v }))} fmt={(v) => `${v}°`} />
            </div>
          )}
          <div className="canvas-wrap slice-wrap" data-testid="slice-canvas">
            {slicesOpened && (manifest || preview) && sliceMode !== 'oblique' && (
              <Suspense fallback={null}>
                <SliceView
                  ctUrl={ctUrl}
                  labelsUrl={labelsUrl}
                  structures={structures}
                  visible={visibleList}
                  layout={sliceMode as SliceLayout}
                  window={win}
                  onWindow={onSliceWindow}
                  labelOpacity={labelOpacity}
                  dragMode={dragMode}
                  dark={dark}
                  zoomSeq={zoomSeq}
                  focusPointLps={findingFocus}
                  onStatus={onSliceStatus}
                  ct={volumeIsCT}
                  linkPoint={link.point}
                  onCrosshair={link.fromSlices}
                  onGrid={link.setSliceGrid}
                  apiRef={sliceApi}
                />
              </Suspense>
            )}
            {sliceMode === 'oblique' && (fullVolume || volume) && bounds && modelOk && (
              <Suspense fallback={null}>
                <ObliqueView volume={(fullVolume || volume)!} lpsToGltf={manifest.lps_to_gltf} bounds={bounds} state={oblique} window={win} onWindow={setWin} orientEl={orientRef2} />
              </Suspense>
            )}
            {sliceMode === 'oblique' && <OrientationMarkers ref={orientRef2} />}
            {sliceStatus.loading && sliceMode !== 'oblique' && (
              <div className="loading" role="status">
                <span className="spinner" aria-hidden="true" />
                {volumeIsCT ? COPY.loadingSlices : COPY.loadingSlicesScan}
              </div>
            )}
            {sliceStatus.error && (
              <div className="error" role="alert">
                {sliceStatus.error}
              </div>
            )}
            <p className="slice-hint">{sliceMode === 'oblique' ? COPY.obliqueHint : COPY.sliceHint}</p>
            {sliceMode !== 'oblique' && <PositionReadout link={link} />}
            {sliceMode !== 'oblique' && slicesOpened && toolOverlay('slices', tab === 'slices', sliceApi, sliceToolsOk)}
          </div>
        </section>
      </main>

      <footer className="notice">
        <p data-testid="notice" data-source={shapesFrom}>
          {!volumeIsCT ? (
            <>
              <strong>{COPY.ruoShort}.</strong> {COPY.noticeVolumeOnly}
            </>
          ) : LABEL_STATUS === 'research' ? (
            <>
              <strong>{COPY.ruoShort}.</strong> {COPY.noticeFor(shapesFrom)}
            </>
          ) : (
            COPY.noticeInvestigationalFor(shapesFrom)
          )}
        </p>
        <p className="meta">
          {manifest?.source?.dataset ? COPY.sourceLine(manifest.source.dataset, manifest.source.subject ?? '') : null}
          {loadInfo && <span className="perf"> {COPY.loadedIn(loadInfo.ms, loadInfo.triangles)}</span>}
        </p>
        <VersionTag />
      </footer>

      {showDownloads && modelOk && (
        <Downloads manifest={manifest} structures={structures} base={base} approved={approved} onClose={() => setShowDownloads(false)} />
      )}
      {reviewOpen && record && !readOnly && (
        <ReviewPanel
          record={record}
          structures={structures}
          versionHash={version?.versionHash ?? null}
          approved={approved}
          reviewer={reviewer}
          onReviewer={setReviewer}
          slicesSeen={slicesOpened}
          tool={tool}
          onTool={(t) => {
            setTool(t)
            if (t === 'erase') setTab('model')
          }}
          radiusMm={radiusMm}
          onRadius={setRadiusMm}
          onRemoveEdit={(i) => {
            const e = record.edits[i]
            void commit((r) => ({ ...r, edits: r.edits.filter((_, k) => k !== i) }), 'undo', e.kind === 'exclude' ? COPY.editExclude(nameOf(e.structure)) : COPY.editErase(nameOf(e.structure), e.radiusMm))
          }}
          onApprove={() => {
            if (!reviewer || !version) return
            const approval = { user: reviewer.name, role: reviewer.role, time: new Date().toISOString(), modelHash: record.modelHash, editsHash: version.editsHash, versionHash: version.versionHash }
            void commit((r) => ({ ...r, approval }), 'approve', `${record.edits.length} corrections`)
            setAnnounce(COPY.approvedLong(approval))
          }}
          onRevoke={() => void commit((r) => ({ ...r, approval: null }), 'revoke', 'approval withdrawn')}
          onClose={() => {
            setReviewOpen(false)
            setTool('view')
          }}
        />
      )}
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
    </div>
  )
}

function Range(props: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; fmt: (v: number) => string }) {
  const id = useRef(`r${Math.random().toString(36).slice(2, 8)}`).current
  return (
    <div className="field range">
      <label htmlFor={id}>{props.label}</label>
      <input
        id={id}
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        aria-valuetext={props.fmt(props.value)}
        onChange={(e) => props.onChange(parseFloat(e.target.value))}
      />
      <output htmlFor={id}>{props.fmt(props.value)}</output>
    </div>
  )
}

