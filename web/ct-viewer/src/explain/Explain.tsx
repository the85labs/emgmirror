import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchBuffer, versioned } from '../lib/fetchCache'
import { hasModel, loadJob, loadManifest, meshSource, normalise, validJob, type Manifest, type Structure } from '../lib/manifest'
import { mark } from '../lib/timings'
import { RESTORE_COPY } from '../model/contextLoss'
import { loadGlb } from '../model/loadGlb'
import { COPY } from '../ui/copy'
import { EXPLAIN } from './copy'
import { partsIn, partTitle, plainName, select, shownStructures, sidesIn, WHOLE, type Side } from './parts'
import { ExplainStage, LOOKS, type Look, type Tool } from './stage'
import './explain.css'

type Mark = { kind: 'point'; id: number; text: string } | { kind: 'stroke'; id: number }
type Status = 'loading' | 'ready' | 'none' | 'failed'

/** The case as the full viewer opens it: the same address without this mode. */
function viewerUrl(): string {
  const u = new URL(location.href)
  u.searchParams.delete('mode')
  return u.pathname + u.search
}

/**
 * "Explain to patient": one touch-first screen with the bones of a case. The light model is shown first and the full
 * one replaces it in place. Read only: nothing here changes the case, and points and drawings stay on this screen.
 */
export default function Explain() {
  const params = useMemo(() => new URLSearchParams(location.search), [])
  const base = params.get('result') || 'sample/'
  const job = validJob(params.get('job'))
  const [status, setStatus] = useState<Status>('loading')
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [bones, setBones] = useState<Structure[]>([])
  const [part, setPart] = useState(WHOLE)
  const [side, setSide] = useState<Side>('Both')
  const [look, setLook] = useState<Look | null>('Front')
  const [tool, setTool] = useState<Tool>('turn')
  const [picked, setPicked] = useState<string | null>(null)
  const [alone, setAlone] = useState(false)
  const [marks, setMarks] = useState<Mark[]>([])
  const [patient, setPatient] = useState(false)
  const [context, setContext] = useState<'ok' | 'restoring' | 'stopped'>('ok')
  const [lightOnly, setLightOnly] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const pinsRef = useRef<HTMLDivElement>(null)
  const edgeL = useRef<HTMLSpanElement>(null)
  const edgeR = useRef<HTMLSpanElement>(null)
  const stage = useRef<ExplainStage | null>(null)
  const nextPoint = useRef(1)
  const bonesRef = useRef<Structure[]>([])

  useEffect(() => {
    let stored: string | null = null
    try {
      stored = localStorage.getItem('ctv-theme')
    } catch {
      /* no storage */
    }
    const q = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => (document.documentElement.dataset.theme = (stored ? stored === 'dark' : q.matches) ? 'dark' : 'light')
    apply()
    q.addEventListener('change', apply)
    document.title = `${EXPLAIN.open} · CT to 3D`
    return () => q.removeEventListener('change', apply)
  }, [])

  useEffect(() => {
    const host = stageRef.current
    if (!host) return
    let live = true
    const st = new ExplainStage(host, {
      onPick: (id) => {
        setAlone(false)
        setPicked(id)
      },
      onMark: (id, p, n) => {
        const point = nextPoint.current++
        const b = bonesRef.current.find((x) => x.id === id)
        st.setPoint(point, p, n)
        setMarks((m) => [...m, { kind: 'point', id: point, text: b ? plainName(b) : '' }])
      },
      onStroke: (id) => setMarks((m) => [...m, { kind: 'stroke', id }]),
      onTurn: () => setLook(null),
      onContext: setContext,
      // written straight to the page: a React update per frame would cost more than the drawing
      onFrame: (pins, edges) => {
        for (const p of pins) {
          const el = pinsRef.current?.querySelector<HTMLElement>(`[data-point="${p.id}"]`)
          if (!el) continue
          el.style.transform = `translate(${p.x}px, ${p.y}px)`
          el.style.opacity = p.behind ? '0.35' : '1'
        }
        if (edgeL.current) edgeL.current.textContent = edges.left
        if (edgeR.current) edgeR.current.textContent = edges.right
      },
    })
    st.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
    stage.current = st

    void (async () => {
      // while a job runs, its manifest may be the mesher's unfinished file: only a finished job is shown
      const [m, js] = await Promise.all([loadManifest(base).catch(() => null), job ? loadJob(job).catch(() => null) : null])
      if (!live) return
      if (!hasModel(m) || (js && js.state !== 'done')) return setStatus('none')
      const list = shownStructures(normalise(m))
      const ids = new Set(list.map((s) => s.id))
      setManifest(m)
      const web = versioned(base, m.combined.web, m.file_versions)
      const first = m.combined.first ? versioned(base, m.combined.first, m.file_versions) : null
      let shown = false
      const show = (root: Parameters<ExplainStage['addModel']>[0]) => {
        st.addModel(root, ids)
        const have = list.filter((s) => st.boneIds.includes(s.id))
        bonesRef.current = have
        if (!have.length) return setStatus('none')
        st.frame(have.map((s) => s.id), 1, 'Front', false)
        setBones(have)
        setStatus('ready')
        shown = true
        requestAnimationFrame(() => mark('firstMeshFrame'))
      }
      if (first) {
        const root = await loadGlb(first).catch(() => null)
        if (!live) return
        if (root) show(root)
      }
      try {
        await fetchBuffer(web)
        const root = await loadGlb(web)
        if (!live) return
        if (shown) st.addModel(root, ids)
        else show(root)
        ;(window as unknown as { __ctvExplain?: unknown }).__ctvExplain = { triangles: st.triangles() } // read-only test hook
      } catch {
        if (!live) return
        if (shown) setLightOnly(true)
        else setStatus('failed')
      }
    })()
    return () => {
      live = false
      st.dispose()
      stage.current = null
    }
  }, [base, job])

  // what is shown follows the part, the side and "show alone"
  const ids = useMemo(() => bones.map((b) => b.id), [bones])
  const parts = useMemo(() => partsIn(ids), [ids])
  const sides = useMemo(() => sidesIn(ids, part), [ids, part])
  const sel = useMemo(() => select(ids, part, side), [ids, part, side])
  const visible = useMemo(() => bones.filter((b) => sel.show.includes(b.id)), [bones, sel])
  useEffect(() => {
    if (ids.length) stage.current?.show(alone && picked ? [picked] : sel.show)
  }, [ids, sel, alone, picked])
  useEffect(() => stage.current?.setPicked(picked), [picked])
  useEffect(() => stage.current?.setTool(tool), [tool])

  const frame = useCallback(
    (s: { frame: string[]; pad: number }, only: string | null, from?: Look) => stage.current?.frame(only ? [only] : s.frame, only ? 1.1 : s.pad, from),
    [],
  )
  const choosePart = (p: string) => {
    const nextSide = sidesIn(ids, p).includes(side) ? side : 'Both'
    setPart(p)
    setSide(nextSide)
    setAlone(false)
    setPicked(null)
    frame(select(ids, p, nextSide), null)
  }
  const chooseSide = (s: Side) => {
    const next = select(ids, part, s)
    setSide(s)
    setAlone(false)
    if (picked && !next.show.includes(picked)) setPicked(null)
    frame(next, null)
  }
  const drop = (m: Mark | undefined) => {
    if (!m) return
    if (m.kind === 'point') stage.current?.removePoint(m.id)
    else stage.current?.removeStroke(m.id)
    setMarks((l) => l.filter((x) => x !== m))
  }
  // a new number exists on the page only after React adds it: draw once more so it lands on its point
  useEffect(() => stage.current?.draw(), [marks])

  const points = marks.filter((m): m is Extract<Mark, { kind: 'point' }> => m.kind === 'point')
  const bone = picked ? bones.find((b) => b.id === picked) : undefined
  const source = meshSource(manifest)
  const ready = status === 'ready'
  const boneNote = bone?.sourceStatus === 'partial' ? EXPLAIN.partialBone : bone?.qc.cut_by_scan_edge ? EXPLAIN.cutByScan : null

  return (
    <div className={`explain${patient ? ' patient' : ''}`} data-testid="explain">
      <header className="ex-head">
        <div>
          <h1>{partTitle(part, side)}</h1>
          <p>{!manifest ? '' : source === 'reference' ? EXPLAIN.sampleCase : EXPLAIN.yourCase}</p>
        </div>
        {!patient && job && <a href="/">{EXPLAIN.myCases}</a>}
        {!patient && <a href={viewerUrl()}>{EXPLAIN.fullViewer}</a>}
        <button aria-pressed={patient} onClick={() => setPatient((v) => !v)} disabled={!ready}>
          {patient ? EXPLAIN.doctorView : EXPLAIN.patientView}
        </button>
      </header>

      <main className="ex-stage">
        <div
          ref={stageRef}
          className="ex-canvas"
          data-testid="explain-canvas"
          tabIndex={0}
          role="img"
          aria-label={EXPLAIN.stage}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 45 : 15
            const k: Record<string, [number, number, number?]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step], '+': [0, 0, 0.85], '=': [0, 0, 0.85], '-': [0, 0, 1 / 0.85] }
            if (!k[e.key]) return
            e.preventDefault()
            if (!k[e.key][2]) setLook(null)
            stage.current?.nudge(...k[e.key])
          }}
        />
        <div ref={pinsRef} className="ex-pins" aria-hidden="true">
          {points.map((p, i) => (
            <span key={p.id} data-point={p.id}>
              {i + 1}
            </span>
          ))}
        </div>
        <span ref={edgeL} className="ex-edge l" />
        <span ref={edgeR} className="ex-edge r" />
        {ready && (
          <div className="ex-parts" role="group" aria-label={EXPLAIN.parts}>
            {parts.map((p) => (
              <button key={p} aria-pressed={p === part} onClick={() => choosePart(p)}>
                {p}
              </button>
            ))}
          </div>
        )}
        {ready && patient && points.length > 0 && (
          <ol className="ex-legend" aria-label={EXPLAIN.points}>
            {points.map((p) => (
              <li key={p.id}>{p.text}</li>
            ))}
          </ol>
        )}
        {ready && (
          <div className="ex-tools" role="group" aria-label={EXPLAIN.tools}>
            {(['turn', 'mark', 'draw'] as const).map((t) => (
              <button key={t} aria-pressed={tool === t} onClick={() => setTool(t)}>
                {EXPLAIN.toolNames[t]}
              </button>
            ))}
            <button onClick={() => drop(marks[marks.length - 1])} disabled={!marks.length}>
              {EXPLAIN.undo}
            </button>
          </div>
        )}
        {(!ready || context !== 'ok') && (
          <div className="ex-wait" role="status">
            {context !== 'ok' ? (
              RESTORE_COPY[context]
            ) : status === 'none' ? (
              <>
                <strong>{EXPLAIN.noModelTitle}</strong>
                <span>{EXPLAIN.noModel}</span>
                <a href={viewerUrl()}>{EXPLAIN.fullViewer}</a>
              </>
            ) : status === 'failed' ? (
              EXPLAIN.failed
            ) : (
              EXPLAIN.loading
            )}
          </div>
        )}
      </main>

      {ready && !patient && (
        <aside className="ex-side">
          {!!manifest?.self_checks?.laterality_inconsistent?.length && (
            <p className="ex-warn" role="alert">
              {EXPLAIN.sidesWarning}
            </p>
          )}
          {lightOnly && <p className="ex-warn">{EXPLAIN.lightOnly}</p>}
          {sides.length > 1 && (
            <section role="group" aria-labelledby="ex-side">
              <h2 id="ex-side">{EXPLAIN.side}</h2>
              <div className="ex-row">
                {sides.map((s) => (
                  <button key={s} aria-pressed={s === side} onClick={() => chooseSide(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </section>
          )}
          <section role="group" aria-labelledby="ex-look">
            <h2 id="ex-look">{EXPLAIN.look}</h2>
            <div className="ex-row pair">
              {LOOKS.map((l) => (
                <button
                  key={l}
                  aria-pressed={l === look}
                  onClick={() => {
                    setLook(l)
                    frame(sel, alone ? picked : null, l)
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
          </section>
          <section>
            <h2 aria-live="polite" data-testid="explain-bone">
              {bone ? plainName(bone) : EXPLAIN.pickHint}
            </h2>
            {boneNote && <p className="ex-soft">{boneNote}</p>}
            <label className="ex-soft" htmlFor="ex-bone">
              {EXPLAIN.pickLabel}
            </label>
            <select
              id="ex-bone"
              value={picked ?? ''}
              onChange={(e) => {
                setAlone(false)
                setPicked(e.target.value || null)
              }}
            >
              <option value="">{EXPLAIN.pickNone}</option>
              {visible.map((b) => (
                <option key={b.id} value={b.id}>
                  {plainName(b)}
                </option>
              ))}
            </select>
            <button
              disabled={!picked}
              aria-pressed={alone}
              onClick={() => {
                setAlone(!alone)
                frame(sel, alone ? null : picked)
              }}
            >
              {alone ? EXPLAIN.notAlone : EXPLAIN.alone}
            </button>
          </section>
          <section>
            <h2>{EXPLAIN.points}</h2>
            <p className="ex-soft">{marks.length ? EXPLAIN.pointsNotSaved : EXPLAIN.pointsHint}</p>
            {points.length > 0 && (
              <ul className="ex-notes">
                {points.map((p, i) => (
                  <li key={p.id}>
                    <b aria-hidden="true">{i + 1}</b>
                    <input
                      aria-label={EXPLAIN.note(i + 1)}
                      value={p.text}
                      maxLength={200}
                      onChange={(e) => setMarks((l) => l.map((x) => (x === p ? { ...p, text: e.target.value } : x)))}
                    />
                    <button aria-label={EXPLAIN.removePoint(i + 1)} onClick={() => drop(p)}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      )}
      <footer className="ex-foot">
        <strong>{COPY.ruoShort}.</strong> {COPY.noticeFor(source)}
        {source === 'reference' && manifest?.source?.dataset ? ` ${manifest.source.dataset}, CC BY 4.0.` : ''}
      </footer>
    </div>
  )
}
