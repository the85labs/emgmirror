import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { XRAY_COPY as C } from '../ui/copy'
import type { Choice, Confirmed } from './api'
import { hasPlane } from './plane'
import { SIDES, VIEW_CODES, type Side, type ViewCode, type Vocabulary } from './vocab'

const XraySkeleton = lazy(() => import('./XraySkeleton'))

export type Mode = 'body' | 'side' | 'xray'
const SOURCE_TXT = 'demo/whole-skeleton/SOURCE.txt'

interface Props {
  vocab: Vocabulary
  imageUrl: string
  aspect: number
  orientation: { row: string | null; column: string | null }
  isPhoto: boolean
  orientationMissing: boolean
  notices: string[]
  confirmed: Confirmed
  history: Confirmed[]
  busy: boolean
  error: string | null
  onChange: (c: Choice) => void
  /** ANN-82: the mode to open in (the case's last view) and a callback when the user switches */
  initialMode?: Mode
  onModeChange?: (m: Mode) => void
}

const when = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function describeChoice(vocab: Vocabulary, c: Choice): string {
  const parts = [c.region ? vocab.display(c.region) ?? c.region : C.viewImageOnly, c.side ? C.sides[c.side] : null, C.views[c.view] ?? c.view, c.flipped ? C.flipImage.toLowerCase() : null]
  return parts.filter(Boolean).join(', ')
}

/** §B-§D: the reference skeleton with the confirmed region accented, the X-ray plane, the display toggles and labels. */
export default function XrayViewer(p: Props) {
  const { confirmed: cf, vocab } = p
  const region = cf.region
  const planeAllowed = !!region && hasPlane(cf.view)
  const [mode, setMode] = useState<Mode>(() =>
    p.initialMode && ['body', 'side', 'xray'].includes(p.initialMode) && (p.initialMode !== 'body' || planeAllowed) ? p.initialMode : planeAllowed ? 'body' : 'side',
  )
  const firstMode = useRef(true)
  const { onModeChange } = p
  useEffect(() => {
    if (firstMode.current) {
      firstMode.current = false
      return
    }
    onModeChange?.(mode)
  }, [mode, onModeChange])
  const [skeleton, setSkeleton] = useState(true)
  const [opacity, setOpacity] = useState(0.8)
  const [brightness, setBrightness] = useState(0)
  const [contrast, setContrast] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [about, setAbout] = useState(false)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [edit, setEdit] = useState<{ region: string; side: Side | ''; view: ViewCode }>({ region: region ?? '', side: cf.side ?? '', view: cf.view })
  const labelRef = useRef<HTMLDivElement>(null)
  const aboutRef = useRef<HTMLHeadingElement>(null)
  const badgeRef = useRef<HTMLButtonElement>(null)
  const id = useId()

  // a plane-less view (oblique / other / no region) cannot be shown on the body
  useEffect(() => {
    if (!planeAllowed && mode === 'body') setMode('side')
  }, [planeAllowed, mode])
  useEffect(() => setEdit({ region: region ?? '', side: cf.side ?? '', view: cf.view }), [region, cf.side, cf.view])
  useEffect(() => {
    if (!about) return
    aboutRef.current?.focus()
    if (source === null)
      fetch(SOURCE_TXT)
        .then((r) => (r.ok ? r.text() : ''))
        .then((t) => setSource(t.trim()))
        .catch(() => setSource(''))
  }, [about, source])

  const accent = region ? vocab.accentBones(region, cf.side) : []
  const context = region ? vocab.contextBones(region) : []
  const focus = region ? vocab.focusOf(region, cf.side) : {}
  const flipOffer = (p.isPhoto && planeAllowed) || (cf.view === 'LAT' && planeAllowed && p.orientationMissing)
  const flip = () => p.onChange({ region: cf.region, view: cf.view, side: cf.side, flipped: !cf.flipped })
  const editSided = vocab.needsSide(edit.region)
  const editValid = !!edit.region && (!editSided || !!edit.side)
  const editChanged = edit.region !== (region ?? '') || (edit.side || null) !== cf.side || edit.view !== cf.view
  const filter = `brightness(${(1 + brightness).toFixed(2)}) contrast(${contrast.toFixed(2)})`

  return (
    <div className="xv" data-testid="xray-viewer" data-mode={mode}>
      <div className="xv-top">
      <div className="xv-bar">
        <fieldset className="xv-seg">
          <legend className="sr-only">{C.modeLabel}</legend>
          {(['body', 'side', 'xray'] as Mode[]).map((m) => (
            <label key={m} className={mode === m ? 'on' : ''} aria-disabled={m === 'body' && !planeAllowed ? true : undefined}>
              <input type="radio" name={`${id}-mode`} value={m} checked={mode === m} disabled={m === 'body' && !planeAllowed} onChange={() => setMode(m)} />
              {C.modes[m]}
            </label>
          ))}
        </fieldset>
      </div>
      {/* display settings: next to the modes on a wide screen, under the 3D view on a phone (xray.css) */}
      <div className="xv-tools">
        {mode !== 'xray' && (
          <label className="xv-check">
            <input type="checkbox" checked={skeleton} onChange={(e) => setSkeleton(e.target.checked)} data-testid="xray-skeleton-toggle" />
            {C.showSkeleton}
          </label>
        )}
        {mode === 'body' && (
          <label className="xv-range">
            {C.opacity}
            <input type="range" min={0} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(+e.target.value)} data-testid="xray-opacity" />
          </label>
        )}
        <label className="xv-range">
          {C.brightness}
          <input type="range" min={-0.5} max={0.5} step={0.05} value={brightness} onChange={(e) => setBrightness(+e.target.value)} data-testid="xray-brightness" />
        </label>
        <label className="xv-range">
          {C.contrast}
          <input type="range" min={0.5} max={2} step={0.05} value={contrast} onChange={(e) => setContrast(+e.target.value)} data-testid="xray-contrast" />
        </label>
        <button
          type="button"
          onClick={() => {
            setBrightness(0)
            setContrast(1)
          }}
        >
          {C.resetDisplay}
        </button>
        {mode === 'xray' && (
          <span className="xv-zoom" role="group" aria-label={C.zoom}>
            {[1, 2].map((z) => (
              <button key={z} type="button" aria-pressed={zoom === z} onClick={() => setZoom(z)}>
                {z}×
              </button>
            ))}
          </span>
        )}
        <button type="button" onClick={() => setAbout(true)} data-testid="xray-about-open">
          {C.about}
        </button>
      </div>
      </div>

      {flipOffer && (
        <div className="xv-orient" role="note" data-testid="xray-orientation">
          <span>{p.isPhoto ? C.photoOrientation : C.orientationNotVerified}</span>
          <button type="button" onClick={flip} disabled={p.busy} aria-pressed={cf.flipped} data-testid="xray-flip">
            {p.isPhoto ? C.flipImage : C.flip}
          </button>
        </div>
      )}

      <div className="xv-stage">
        <button type="button" ref={badgeRef} className="xv-badge" onClick={() => setAbout(true)} data-testid="xray-badge">
          {C.badge}
        </button>
        <div className="xv-3d" hidden={mode === 'xray'}>
          {loadError ? (
            <p className="xv-error" role="alert">
              {C.skeletonFailed}
            </p>
          ) : (
            <Suspense fallback={null}>
              <XraySkeleton
                accent={accent}
                context={context}
                focus={focus}
                plain={!region}
                view={cf.view}
                side={cf.side}
                plane={mode === 'body' && planeAllowed}
                imageUrl={p.imageUrl}
                aspect={p.aspect}
                orientation={p.orientation}
                flipped={cf.flipped}
                skeletonVisible={skeleton}
                opacity={opacity}
                brightness={brightness}
                contrast={contrast}
                labelRef={labelRef}
                onReady={() => setReady(true)}
                onError={setLoadError}
              />
            </Suspense>
          )}
          {!ready && !loadError && <p className="xv-loading">{C.loadingSkeleton}</p>}
          <div className="xv-plane-label" ref={labelRef} data-testid="xray-plane-label">
            {C.planeLabel}
          </div>
        </div>
        {mode !== 'body' && (
          <figure className={`xv-image ${zoom > 1 && mode === 'xray' ? 'zoomed' : ''}`} data-testid="xray-image-panel">
            <div className="xv-img-wrap" tabIndex={mode === 'xray' ? 0 : undefined}>
              <img
                src={p.imageUrl}
                alt={C.imageAlt}
                data-testid="xray-image"
                style={{
                  filter,
                  transform: cf.flipped ? 'scaleX(-1)' : undefined,
                  ...(mode === 'xray' && zoom > 1 ? { width: `${zoom * 100}%`, height: `${zoom * 100}%` } : {}),
                }}
              />
            </div>
            <figcaption>{C.planeLabel}</figcaption>
          </figure>
        )}
      </div>

      <div className="xv-notes">
        <p className="xv-subline" data-testid="xray-subline">
          {C.subline}
        </p>
        <p data-testid="xray-adult-note">{C.adultNote}</p>
        {region === 'elbow' && <p data-testid="xray-elbow-note">{C.elbowNote}</p>}
        {!region && <p data-testid="xray-e2-viewer">{C.e2OutOfMvp}</p>}
        <p className="xv-display-only">{C.displayOnly}</p>
        {p.notices.length > 0 && (
          <ul className="xv-notices" role="note" data-testid="xray-notices">
            {p.notices.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </div>

      <details className="xv-change" data-testid="xray-change">
        <summary>{C.regionChange}</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (editValid && editChanged) p.onChange({ region: edit.region, view: edit.view, side: editSided ? (edit.side as Side) : null, flipped: cf.flipped })
          }}
        >
          <label>
            {C.bodyArea}
            <select value={edit.region} onChange={(e) => setEdit({ ...edit, region: e.target.value, side: vocab.needsSide(e.target.value) ? edit.side : '' })} data-testid="xray-change-region">
              <option value="">{C.choose}</option>
              {vocab.regions.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {C.view}
            <select value={edit.view} onChange={(e) => setEdit({ ...edit, view: e.target.value as ViewCode })} data-testid="xray-change-view">
              {VIEW_CODES.map((c) => (
                <option key={c} value={c}>
                  {C.views[c]}
                </option>
              ))}
            </select>
          </label>
          {editSided && (
            <fieldset>
              <legend>{C.side}</legend>
              {SIDES.map((s) => (
                <label key={s}>
                  <input type="radio" name={`${id}-cs`} value={s} checked={edit.side === s} onChange={() => setEdit({ ...edit, side: s })} />
                  {C.sides[s]}
                </label>
              ))}
            </fieldset>
          )}
          <button type="submit" className="primary" disabled={!editValid || !editChanged || p.busy} data-testid="xray-change-apply">
            {C.apply}
          </button>
        </form>
      </details>
      {p.error && (
        <p role="alert" className="xc-error">
          {p.error}
        </p>
      )}

      {about && (
        <section className="xv-about" role="dialog" aria-modal="false" aria-labelledby={`${id}-about`} data-testid="xray-about" onKeyDown={(e) => e.key === 'Escape' && (setAbout(false), badgeRef.current?.focus())}>
          <h2 id={`${id}-about`} tabIndex={-1} ref={aboutRef}>
            {C.aboutTitle}
          </h2>
          {C.aboutModel.map((t) => (
            <p key={t}>{t}</p>
          ))}
          <p>{C.aboutSourceFile}</p>
          <pre className="xv-source" data-testid="xray-source">
            {source ?? ''}
          </pre>
          <p data-testid="xray-chosen-by">{cf.by === 'file_confirmed' ? C.chosenFromFile : C.chosenByYou}</p>
          {p.history.length > 0 && (
            <>
              <h3>{C.historyTitle}</h3>
              <ol data-testid="xray-history">
                {p.history.map((h, i) => (
                  <li key={`${h.at}-${i}`}>
                    {when(h.at)}: {describeChoice(vocab, h)} ({h.by === 'file_confirmed' ? C.chosenFromFile : C.chosenByYou})
                  </li>
                ))}
              </ol>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setAbout(false)
              badgeRef.current?.focus()
            }}
          >
            {C.aboutClose}
          </button>
        </section>
      )}
    </div>
  )
}
