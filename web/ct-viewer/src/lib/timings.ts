// Latency instrumentation (DW-2, ANN-83). Every milestone is a `performance.mark` named `ctv:<name>` and a value
// in `window.__ctvTimings`, in ms since navigation start (`performance.now()`), so a test harness, the
// DevTools performance panel and field measurements read the same numbers.
//
// Milestones (the latency budget is in docs/ct_platform/results/latency_*.md):
//   manifestLoaded    manifest.json (or preview.json for a case still processing) parsed
//   firstVolumeFrame  first rendered frame of the 3D volume (the small progressive step when there is one)
//   fullVolumeFrame   the full-resolution render volume on screen
//   firstMeshFrame    first frame with the 3D model's meshes on screen (draft or final)
//   slicesReady       the CT slice views drawn
//   viewSwitches      every tab change: click to the next painted frame of the new view

export type Milestone = 'manifestLoaded' | 'firstVolumeFrame' | 'fullVolumeFrame' | 'firstMeshFrame' | 'slicesReady'

export interface ViewSwitch {
  from: string
  to: string
  ms: number
}

export interface CtvTimings extends Partial<Record<Milestone, number>> {
  viewSwitches: ViewSwitch[]
  /** how the case's data arrived: 'network', 'cache' (HTTP or Cache Storage) or 'pinned' (offline pin) */
  source?: string
}

function store(): CtvTimings {
  const w = window as unknown as { __ctvTimings?: CtvTimings }
  if (!w.__ctvTimings) w.__ctvTimings = { viewSwitches: [] }
  return w.__ctvTimings
}

/** Record a milestone once (the first occurrence counts). Returns its time in ms since navigation start. */
export function mark(name: Milestone): number {
  const t = store()
  if (t[name] !== undefined) return t[name]!
  const now = performance.now()
  t[name] = Math.round(now)
  try {
    performance.mark(`ctv:${name}`)
  } catch {
    /* User Timing unavailable */
  }
  return now
}

/** Time a view switch: from now to the second animation frame after the new view is shown (it has painted). */
export function timeViewSwitch(from: string, to: string): void {
  if (from === to) return
  const t0 = performance.now()
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const ms = Math.round(performance.now() - t0)
      store().viewSwitches.push({ from, to, ms })
      try {
        performance.measure(`ctv:viewSwitch:${from}->${to}`, { start: t0, duration: ms })
      } catch {
        /* User Timing unavailable */
      }
    }),
  )
}

export function timings(): CtvTimings {
  return store()
}

store()
