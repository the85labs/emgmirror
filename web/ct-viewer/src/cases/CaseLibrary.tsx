import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { caseUrl, loadCases, updateCase, type Case } from './api'
import { prefetchWhenIdle } from '../lib/prefetch'
import { EXPLAIN, explainUrl } from '../explain/copy'
import './cases.css'

// ANN-82 (DW-1): "My cases" is the first screen for a signed-in user. Every upload (CT, MRI, X-ray), newest first;
// one tap opens a case in the view it was last shown in. Copy stays non-clinical: these are uploads, not findings.

const MODALITY: Record<string, string> = { CT: 'CT', MR: 'MRI', XR: 'X-ray' }
const DEFAULT_TITLE: Record<string, string> = { CT: 'CT scan', MR: 'MRI scan', XR: 'X-ray' }
const STEP: Record<string, string> = {
  received: 'Waiting in line',
  reading: 'Reading the scan',
  preview_ready: 'Volume ready, building the 3D model',
  segmenting: 'Finding structures',
  'building 3D': 'Building the 3D model',
}
const KIND: Record<string, string> = { mesh: '3D model', volume_only: 'Images only', xray_2d: '2D image' }
const ACTIVE = new Set(['queued', 'running'])

export function caseTitle(c: Case): string {
  return c.label || DEFAULT_TITLE[c.modality ?? ''] || 'Upload'
}

export function caseStatus(c: Case): { text: string; tone: 'ready' | 'busy' | 'failed' | 'idle' } {
  if (c.state === 'done') return { text: 'Ready', tone: 'ready' }
  if (c.state === 'failed') return { text: 'Did not finish', tone: 'failed' }
  if (c.state === 'uploading') return { text: 'Upload not finished', tone: 'idle' }
  if (c.state === 'queued') return { text: STEP.received, tone: 'busy' }
  return { text: STEP[c.step ?? ''] ?? 'Processing', tone: 'busy' }
}

const when = (iso: string | null) => {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** Search: every word must appear in the label, type, body area, kind or status. */
export function matches(c: Case, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [caseTitle(c), c.modality, MODALITY[c.modality ?? ''], c.region, ...(c.regions ?? []), KIND[c.kind ?? ''], caseStatus(c).text, when(c.created)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return words.every((w) => hay.includes(w))
}

export default function CaseLibrary({ initial, onNewUpload }: { initial: Case[]; onNewUpload: () => void }) {
  const [list, setList] = useState<Case[]>(initial)
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLUListElement>(null)

  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
    document.title = 'My cases · CT to 3D'
    prefetchWhenIdle() // DW-2: the newest cases open from this device's cache
  }, [])

  // follow cases that are still being processed
  const busy = list.some((c) => ACTIVE.has(c.state ?? ''))
  useEffect(() => {
    if (!busy) return
    const ctl = new AbortController()
    const t = setInterval(() => {
      void loadCases(ctl.signal).then((next) => next && setList(next))
    }, 5000)
    return () => {
      clearInterval(t)
      ctl.abort()
    }
  }, [busy])

  // "/" focuses the search box from anywhere on the page (not while typing); registered as the list renders, so a
  // key pressed right after the cases appear is not lost
  useLayoutEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const shown = useMemo(() => list.filter((c) => matches(c, query)), [list, query])

  const cards = () => Array.from(gridRef.current?.querySelectorAll<HTMLAnchorElement>('a.case-open') ?? [])

  /** Arrow keys move between cases (Up/Down by a row of the grid); Enter opens (a link). */
  const onGridKey = useCallback((e: KeyboardEvent<HTMLUListElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
    const all = cards()
    const i = all.indexOf(document.activeElement as HTMLAnchorElement)
    if (i < 0) return
    const top = all[0].offsetTop
    const perRow = Math.max(1, all.filter((a) => a.offsetTop === top).length)
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: i - perRow, ArrowDown: i + perRow, Home: 0, End: all.length - 1 }[e.key]!
    if (next < 0 || next >= all.length) return
    e.preventDefault()
    all[next].focus()
  }, [])

  async function saveLabel(c: Case, label: string) {
    setRenaming(null)
    if ((c.label ?? '') === label.trim()) return
    try {
      const updated = await updateCase(c.job, { label: label.trim() || null })
      setList((l) => l.map((x) => (x.job === c.job ? { ...x, label: updated.label } : x)))
      setMessage(updated.label ? `Renamed to ${updated.label}.` : 'Name cleared.')
    } catch (e) {
      setMessage((e as Error).message)
    }
  }

  return (
    <div className="home cases-home" data-testid="case-library">
      <a className="skip" href="#case-grid">
        Skip to cases
      </a>
      <header className="home-top">
        <span className="home-brand">CT to 3D</span>
        <span className="home-ruo">Research use only. Not for diagnosis or surgical planning.</span>
      </header>
      <main className="cases-main">
        <div className="cases-head">
          <h1>My cases</h1>
          <button className="primary cases-new" onClick={onNewUpload}>
            New upload
          </button>
        </div>
        {list.length > 0 && (
          <div className="cases-search">
            <label htmlFor="case-search" className="sr-only">
              Search cases
            </label>
            <input
              id="case-search"
              ref={searchRef}
              type="search"
              placeholder="Search by name, type or body area"
              aria-keyshortcuts="/"
              aria-describedby="case-count"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || (e.key === 'Enter' && shown.length)) {
                  e.preventDefault()
                  cards()[0]?.focus()
                }
                if (e.key === 'Escape') setQuery('')
              }}
            />
            <kbd aria-hidden="true">/</kbd>
          </div>
        )}
        <p id="case-count" className="cases-count" role="status" aria-live="polite">
          {list.length === 0 ? '' : query ? `${shown.length} of ${list.length} cases` : `${list.length} ${list.length === 1 ? 'case' : 'cases'}`}
          {message && <span className="sr-only"> {message}</span>}
        </p>

        {list.length === 0 ? (
          <div className="cases-empty" data-testid="cases-empty">
            <h2>No cases yet</h2>
            <p>Upload a CT or MRI scan, or a single X-ray. It will be listed here, and you can open it again at any time.</p>
            <button className="primary" onClick={onNewUpload}>
              Upload a scan
            </button>
          </div>
        ) : shown.length === 0 ? (
          <p className="cases-none">No case matches “{query}”.</p>
        ) : (
          <ul id="case-grid" className="case-grid" ref={gridRef} onKeyDown={onGridKey} aria-label="Cases, newest first">
            {shown.map((c) => {
              const st = caseStatus(c)
              const title = caseTitle(c)
              return (
                <li key={c.job} className="case-card" data-testid="case-card" data-job={c.job}>
                  <a className="case-open" href={caseUrl(c)} aria-label={`${title}, ${MODALITY[c.modality ?? ''] ?? 'upload'}${c.region ? `, ${c.region}` : ''}, ${when(c.created)}, ${st.text}`}>
                    <span className="case-thumb">
                      {c.thumbnail ? <img src={c.thumbnail} alt="" loading="lazy" decoding="async" /> : <span className="case-thumb-empty" aria-hidden="true">{MODALITY[c.modality ?? ''] ?? '…'}</span>}
                      {c.modality && <span className={`case-badge m-${c.modality}`}>{MODALITY[c.modality]}</span>}
                    </span>
                    <span className="case-text">
                      <span className="case-title">{title}</span>
                      <span className="case-meta">{[c.region, c.state === 'done' ? KIND[c.kind ?? ''] : null].filter(Boolean).join(' · ') || ' '}</span>
                      <span className="case-date">{when(c.created)}</span>
                      <span className={`case-status s-${st.tone}`}>
                        {st.text}
                        {st.tone === 'busy' && (
                          <span className="case-bar" role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(c.progress * 100)}>
                            <span style={{ width: `${Math.max(5, Math.round(c.progress * 100))}%` }} />
                          </span>
                        )}
                      </span>
                    </span>
                  </a>
                  {renaming === c.job ? (
                    <form
                      className="case-rename"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void saveLabel(c, String(new FormData(e.currentTarget).get('label') ?? ''))
                      }}
                    >
                      <label className="sr-only" htmlFor={`label-${c.job}`}>
                        Name for this case
                      </label>
                      <input
                        id={`label-${c.job}`}
                        name="label"
                        defaultValue={c.label ?? ''}
                        maxLength={80}
                        autoFocus
                        placeholder={DEFAULT_TITLE[c.modality ?? ''] ?? 'Name'}
                        onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)}
                      />
                      <button type="submit">Save</button>
                    </form>
                  ) : (
                    <div className="case-actions">
                      {c.state === 'done' && c.kind === 'mesh' && (
                        <a className="case-explain" href={explainUrl(caseUrl(c))} aria-label={`${EXPLAIN.open}: ${title}`}>
                          {EXPLAIN.open}
                        </a>
                      )}
                      <button className="case-rename-btn" onClick={() => setRenaming(c.job)} aria-label={`Rename ${title}`}>
                        Rename
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        <p className="home-try cases-sample">
          <a className="sample-link" href="/?result=demo/whole-skeleton/">
            Open the full-body skeletal CT reference
          </a>{' '}
          <a className="sample-link" href="/?result=demo/whole-skeleton/&mode=explain">
            Try the patient screen with it
          </a>{' '}
          (reference data, not one of your uploads)
        </p>
      </main>
    </div>
  )
}
