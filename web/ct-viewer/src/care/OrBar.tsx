import { useCallback, useEffect, useRef, useState } from 'react'
import { isPinned, pinCase, unpinCase } from '../lib/pin'
import { CARE } from './copy'

export type OrTab = 'model' | 'volume' | 'slices'

/** Screen wake lock while OR mode is open (Wake Lock API); re-taken when the tab becomes visible again. */
export function useWakeLock(active: boolean): 'on' | 'unavailable' | 'off' {
  const [state, setState] = useState<'on' | 'unavailable' | 'off'>('off')
  useEffect(() => {
    if (!active) return
    const wl = (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void>; addEventListener: (e: string, f: () => void) => void }> } }).wakeLock
    if (!wl) {
      setState('unavailable')
      return
    }
    let sentinel: { release: () => Promise<void> } | null = null
    let live = true
    const take = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const s = await wl.request('screen')
        if (!live) {
          void s.release()
          return
        }
        sentinel = s
        setState('on')
        s.addEventListener('release', () => live && setState('off'))
      } catch {
        if (live) setState('unavailable')
      }
    }
    void take()
    const onVis = () => void take()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', onVis)
      void sentinel?.release().catch(() => undefined)
    }
  }, [active])
  return state
}

/**
 * No accidental navigation out of OR mode: a reload or tab close asks the browser's own question; the back
 * button is caught (a guard history entry) and asks ours. `leave()` is the one way out.
 */
export function useLeaveGuard(active: boolean, onAsk: () => void) {
  const guard = useRef(false)
  const ask = useRef(onAsk)
  ask.current = onAsk
  useEffect(() => {
    if (!active) return
    guard.current = true
    const before = (e: BeforeUnloadEvent) => {
      if (!guard.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    history.pushState({ ctvOrGuard: true }, '', location.href)
    const pop = () => {
      if (!guard.current) return
      history.pushState({ ctvOrGuard: true }, '', location.href)
      ask.current()
    }
    window.addEventListener('beforeunload', before)
    window.addEventListener('popstate', pop)
    return () => {
      window.removeEventListener('beforeunload', before)
      window.removeEventListener('popstate', pop)
    }
  }, [active])
  return useCallback((url: string) => {
    guard.current = false
    location.replace(url)
  }, [])
}

function useFullscreen(): [boolean, () => void] {
  const [on, setOn] = useState(() => !!document.fullscreenElement)
  useEffect(() => {
    const f = () => setOn(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', f)
    return () => document.removeEventListener('fullscreenchange', f)
  }, [])
  const toggle = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => undefined)
    else void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => undefined)
  }, [])
  return [on, toggle]
}

interface Props {
  tab: OrTab
  onTab: (t: OrTab) => void
  job: string | null
  online: boolean
  /** the address of the normal viewer for this case (OR mode off) */
  exitUrl: string
}

/** OR mode chrome (ANN-86): one large view switch, pin, offline and keep-awake state, full screen, leave. */
export default function OrBar({ tab, onTab, job, online, exitUrl }: Props) {
  const [pinned, setPinned] = useState(false)
  const [pinBusy, setPinBusy] = useState(false)
  const [pinError, setPinError] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const awake = useWakeLock(true)
  const [full, toggleFull] = useFullscreen()
  const leave = useLeaveGuard(true, () => setAsking(true))
  const dlg = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (job) void isPinned(job).then(setPinned)
  }, [job])

  // the first touch anywhere enters full screen (browsers only allow it from a user gesture)
  useEffect(() => {
    const once = () => {
      if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => undefined)
    }
    window.addEventListener('pointerdown', once, { once: true, capture: true })
    return () => window.removeEventListener('pointerdown', once, { capture: true })
  }, [])

  useEffect(() => {
    const d = dlg.current
    if (!d) return
    if (asking && !d.open) d.showModal()
    if (!asking && d.open) d.close()
  }, [asking])

  async function togglePin() {
    if (!job) return
    setPinBusy(true)
    setPinError(null)
    try {
      if (pinned) await unpinCase(job)
      else await pinCase(job)
      setPinned(await isPinned(job))
    } catch (e) {
      setPinError((e as Error).message)
    } finally {
      setPinBusy(false)
    }
  }

  const status = online ? CARE.orOnline : pinned ? CARE.orOfflinePinned : CARE.orOfflineNotPinned
  return (
    <div className="or-bar" role="region" aria-label={CARE.orBar} data-testid="or-bar">
      <div className="or-switch" role="radiogroup" aria-label={CARE.orModeLabel}>
        {(['model', 'volume', 'slices'] as const).map((t) => (
          <button key={t} role="radio" aria-checked={tab === t} onClick={() => onTab(t)} data-testid={`or-tab-${t}`}>
            {CARE.orModes[t]}
          </button>
        ))}
      </div>
      <div className="or-actions">
        <button aria-pressed={pinned} onClick={() => void togglePin()} disabled={!job || pinBusy} title={job ? undefined : CARE.orPinNoJob} data-testid="or-pin">
          {pinBusy ? CARE.orPinBusy : pinned ? CARE.orPinned : CARE.orPin}
        </button>
        <span className={`or-net ${online ? 'online' : 'offline'}`} role="status" data-testid="or-offline">
          {status}
        </span>
        <span className={`or-awake ${awake}`} data-testid="or-awake">
          {awake === 'on' ? CARE.orAwakeOn : awake === 'unavailable' ? CARE.orAwakeOff : ''}
        </span>
        <button onClick={toggleFull} aria-pressed={full} data-testid="or-fullscreen">
          {full ? CARE.orExitFullscreen : CARE.orFullscreen}
        </button>
        <button className="or-exit" onClick={() => setAsking(true)} data-testid="or-exit">
          {CARE.orExit}
        </button>
      </div>
      {pinError && <p role="alert">{pinError}</p>}
      <dialog ref={dlg} className="or-leave" aria-labelledby="or-leave-title" onClose={() => setAsking(false)} onCancel={() => setAsking(false)} data-testid="or-leave">
        <h2 id="or-leave-title">{CARE.orLeaveTitle}</h2>
        <p>{CARE.orLeaveBody}</p>
        <div className="job-actions">
          <button onClick={() => setAsking(false)} autoFocus>
            {CARE.orStay}
          </button>
          <button
            className="primary"
            onClick={() => {
              if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => undefined)
              leave(exitUrl)
            }}
          >
            {CARE.orLeave}
          </button>
        </div>
      </dialog>
    </div>
  )
}
