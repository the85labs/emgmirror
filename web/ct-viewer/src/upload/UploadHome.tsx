import { useEffect, useRef, useState } from 'react'
import { zipSync } from 'fflate'
import { rememberUploadName } from '../lib/jobs'
import { emit } from '../lib/events'
import { prefetchWhenIdle } from '../lib/prefetch'
import { registerSW } from '../lib/offline'
import ConsentGate, { type ConsentRecord } from './ConsentGate'
import RedactStep from './RedactStep'
import { xrayUploadRefusal } from '../xray/uploadChecks'
import { XRAY_ACCEPT, XRAY_ENTRY } from './xrayEntry'
import { SharedWithMe } from '../care/ShareDialog'

type Phase =
  | { kind: 'idle' }
  | { kind: 'packing'; files: number }
  | { kind: 'uploading'; pct: number }
  | { kind: 'choosing'; job: string; listing: SeriesListing; choice: string; starting: boolean }
  | { kind: 'xray'; file: File }
  | { kind: 'processing'; job: string; step: string; since: number; xray?: boolean }
  | { kind: 'failed'; message: string }

const STEP_LABEL: Record<string, string> = {
  received: 'Waiting in line',
  reading: 'Reading the scan',
  preview_ready: 'Opening the 3D volume',
  segmenting: 'Finding bones, organs and vessels',
  'building 3D': 'Building the 3D model',
  done: 'Done',
}
const ORDER = ['reading', 'segmenting', 'building 3D']

const PART = 16 * 1024 * 1024 // the host accepts at most 32 MB per request
// Demo 003: an X-ray goes up in 1 MB parts, so a slow phone connection or tunnel shows steady progress and a
// dropped request repeats 1 MB, not the whole photo
const XRAY_PART = 1024 * 1024

/** Volume formats that carry no modality: the user says whether it is CT or MRI. DICOM reports its own. */
const VOLUME_FILE = /\.(nii|nii\.gz|nrrd|nhdr|mha|mhd|hdr|img)$/i
export type UploadModality = 'CT' | 'MR'
export function needsModality(files: File[]): boolean {
  return files.some((f) => VOLUME_FILE.test(f.name)) && !files.some((f) => /\.(dcm|zip|png|jpe?g)$/i.test(f.name))
}

/** A single X-ray (ANN-65): one DICOM file, PNG or JPEG chosen on its own (not a folder). */
const XRAY_FILE = /\.(dcm|png|jpe?g)$/i
export function isXrayUpload(files: File[], fromFolder: boolean): boolean {
  return !fromFolder && files.length === 1 && XRAY_FILE.test(files[0].name)
}
export const XRAY_WARNING = 'X-rays can show names or hospital details inside the image.'
/** The files of a file input's change event; the input is then cleared, so choosing the same file again (after
 * "Choose another file") still fires a change event on phones. */
function takeFiles(e: { target: HTMLInputElement }): File[] {
  const files = Array.from(e.target.files ?? [])
  e.target.value = ''
  return files
}

async function api(method: string, url: string, body?: Blob): Promise<any> {
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { method, body })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.detail || `Upload failed (${r.status})`)
      return j
    } catch (e) {
      last = e
      if (e instanceof Error && /Expected part|larger than|Upload a /.test(e.message)) break
      await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)))
    }
  }
  throw last instanceof Error ? last : new Error('Upload failed: check your connection and try again.')
}

/** One series (DICOM ZIP) or volume file (ZIP with several volumes) the server can load: `GET /api/jobs/{job}/series`. */
export interface SeriesCandidate {
  id: string | null
  usable: boolean
  default: boolean
  problems: string[]
  // DICOM series
  series_number?: number
  description?: string | null
  kernel?: string | null
  modality?: string | null
  rows?: number
  cols?: number
  slices?: number
  slice_thickness_mm?: number | null
  slice_spacing_mm?: number | null
  // volume files
  name?: string
  dimensions_xyz?: number[]
  spacing_mm_xyz?: number[]
  looks_like_mask?: boolean
}

export interface SeriesListing {
  kind: 'dicom' | 'volumes' | 'volume'
  /** more than one usable candidate: the user may choose */
  selectable: boolean
  default: string | null
  default_reason?: string | null
  error?: string | null
  candidates: SeriesCandidate[]
}

const mm = (v: number | null | undefined) => (typeof v === 'number' ? `${+v.toFixed(2)} mm` : null)

/** Short title and detail line for one candidate. */
export function describeCandidate(c: SeriesCandidate): { title: string; detail: string } {
  if (c.series_number !== undefined) {
    const title = [`Series ${c.series_number}`, c.description].filter(Boolean).join(' · ')
    const detail = [
      c.modality,
      c.slices !== undefined ? `${c.slices} slices` : null,
      mm(c.slice_thickness_mm ?? c.slice_spacing_mm),
      c.cols && c.rows ? `${c.cols}×${c.rows}` : null,
      c.kernel ? `kernel ${c.kernel}` : null,
    ]
    return { title, detail: detail.filter(Boolean).join(' · ') }
  }
  const detail = [
    c.dimensions_xyz?.join('×'),
    c.spacing_mm_xyz ? `${c.spacing_mm_xyz.map((v) => +v.toFixed(2)).join('×')} mm` : null,
    c.looks_like_mask ? 'looks like a mask or label file' : null,
  ]
  return { title: c.name ?? c.id ?? 'Volume', detail: detail.filter(Boolean).join(' · ') }
}

/** The series listing of an uploaded ZIP; null when the server has none (processing then picks automatically). */
async function loadSeries(job: string): Promise<SeriesListing | null> {
  const r = await fetch(`/api/jobs/${job}/series`)
  const j = await r.json().catch(() => ({}))
  if (r.status === 422) throw new Error(j.detail || 'The scan could not be read.')
  return r.ok && Array.isArray(j.candidates) ? (j as SeriesListing) : null
}

async function startJob(job: string, series?: string): Promise<void> {
  const q = new URLSearchParams()
  if (series) q.set('series', series)
  await api('POST', `/api/jobs/${job}/start${series ? `?${q}` : ''}`)
}

/** Upload in 16 MB parts. Returns the job id; processing starts with `startJob`. */
async function upload(blob: Blob, name: string, onPct: (p: number) => void, consent: ConsentRecord, modality?: UploadModality): Promise<string> {
  // ANN-77: the notice version and time the user agreed travel with every job; the server refuses a job without them
  const q = new URLSearchParams({ name, consent_at: consent.consent_at, notice_version: consent.notice_version })
  if (modality) q.set('modality', modality)
  const { job } = await api('POST', `/api/jobs?${q}`)
  emit('upload_started', { job_id: job })
  const size = /^xray\./.test(name) ? XRAY_PART : PART
  const parts = Math.max(1, Math.ceil(blob.size / size))
  for (let n = 0; n < parts; n++) {
    try {
      await api('PUT', `/api/jobs/${job}/part?n=${n}`, blob.slice(n * size, (n + 1) * size))
    } catch (e) {
      // the server already has this part (its reply was lost): carry on
      if (!(e instanceof Error && e.message === `Expected part ${n + 1}.`)) throw e
    }
    onPct(Math.round(((n + 1) / parts) * 100))
  }
  return job
}

async function packFolder(files: File[]): Promise<Blob> {
  const entries: Record<string, Uint8Array> = {}
  for (const f of files) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    if (entries[rel]) {
      // Duplicate relative path – abort and surface a clear error to the user.
      throw new Error(`Duplicate file path "${rel}" in folder upload. Rename or remove the duplicate files.`)
    }
    entries[rel] = new Uint8Array(await f.arrayBuffer())
  }
  return new Blob([zipSync(entries, { level: 0 })], { type: 'application/zip' })
}

/** `library`: the user has a case library (ANN-82); the header then links back to it. */
export default function UploadHome({ library = false }: { library?: boolean } = {}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [drag, setDrag] = useState(false)
  // ANN-77: null until the notice is agreed to; the file picker is not rendered before that
  const [consent, setConsent] = useState<ConsentRecord | null>(null)
  const [modality, setModality] = useState<UploadModality>('CT')
  const fileRef = useRef<HTMLInputElement>(null)

  // DW-2: once the home screen is up, warm the browser cache with the most recent cases (low priority), and
  // register the service worker so the viewer shell is available offline
  useEffect(() => {
    void registerSW()
    prefetchWhenIdle()
  }, [])
  const folderRef = useRef<HTMLInputElement>(null)
  const xrayRef = useRef<HTMLInputElement>(null)
  const [, tick] = useState(0)
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
  }, [])

  // poll the job until the scan can be viewed (the 3D volume, right after reading), then open the viewer;
  // the viewer keeps following the job and adds the 3D model when it is ready
  useEffect(() => {
    if (phase.kind !== 'processing') return
    let stop = false
    const t = setInterval(async () => {
      tick((n) => n + 1)
      try {
        const r = await fetch(`/api/jobs/${phase.job}`)
        if (!r.ok) throw new Error('This job is no longer available.')
        const s = await r.json()
        if (stop) return
        // a failed job opens in the viewer too: it shows the reason with Retry and Upload a different series
        if (s.state === 'done' || s.state === 'failed' || s.preview?.ready) location.href = `/?result=${encodeURIComponent(`/results/${phase.job}/`)}&job=${phase.job}`
        else if (s.step !== phase.step) setPhase({ ...phase, step: s.step })
      } catch (e) {
        if (!stop) setPhase({ kind: 'failed', message: (e as Error).message })
      }
    }, phase.xray ? 1000 : 3000) // an X-ray is ready within seconds: do not keep the phone waiting
    return () => {
      stop = true
      clearInterval(t)
    }
  }, [phase])

  /** `redacted`: an X-ray covered in the browser (ANN-78); only these bytes are uploaded, never the chosen file. */
  async function start(files: File[], fromFolder: boolean, redacted?: { blob: Blob; name: string }) {
    if (!files.length || !consent) return
    const refused = xrayUploadRefusal(files, fromFolder) // ANN-67: HEIC photos, several photos at once
    if (refused) return setPhase({ kind: 'failed', message: refused })
    // an X-ray: the user covers printed details first (RedactStep); the upload starts with the covered image
    if (isXrayUpload(files, fromFolder) && !redacted) {
      setPhase({ kind: 'xray', file: files[0] })
      return
    }
    try {
      let blob: Blob
      let name: string
      const one = files[0]
      if (files.length === 1 && /\.(nhdr|mhd|hdr|img|raw|zraw)$/i.test(one.name)) {
        throw new Error('This format uses paired files. Select the header and its data file together, or choose the folder containing the complete scan.')
      }
      if (redacted) {
        // an X-ray's file name often holds the patient's name: the server only needs the type
        blob = redacted.blob
        name = redacted.name
      } else if (!fromFolder && files.length === 1 && /\.(zip|nii|nii\.gz|nrrd|mha)$/i.test(one.name)) {
        blob = one
        name = one.name
      } else {
        setPhase({ kind: 'packing', files: files.length })
        blob = await packFolder(files)
        name = 'scan.zip'
      }
      setPhase({ kind: 'uploading', pct: 0 })
      const job = await upload(blob, name, (pct) => setPhase({ kind: 'uploading', pct }), consent, needsModality(files) ? modality : undefined)
      // kept in this tab only, so the delete dialog can name the upload; never sent to the server
      rememberUploadName(job, fromFolder || files.length > 1 ? `${files.length} files` : one.name)
      // a ZIP may hold several series (or volumes): when there is a choice, ask before processing
      const listing = /\.zip$/i.test(name) ? await loadSeries(job) : null
      if (listing?.selectable) {
        const usable = listing.candidates.filter((c) => c.usable && c.id !== null)
        setPhase({ kind: 'choosing', job, listing, choice: listing.default ?? usable[0]?.id ?? '', starting: false })
        return
      }
      await startJob(job)
      setPhase({ kind: 'processing', job, step: 'received', since: Date.now(), xray: !!redacted })
    } catch (e) {
      setPhase({ kind: 'failed', message: (e as Error).message })
    }
  }

  async function confirmChoice() {
    if (phase.kind !== 'choosing' || phase.starting) return
    const { job, listing, choice } = phase
    setPhase({ ...phase, starting: true })
    try {
      await startJob(job, choice === listing.default ? undefined : choice)
      setPhase({ kind: 'processing', job, step: 'received', since: Date.now() })
    } catch (e) {
      setPhase({ kind: 'failed', message: (e as Error).message })
    }
  }

  function cancelChoice() {
    if (phase.kind !== 'choosing') return
    void fetch(`/api/jobs/${phase.job}`, { method: 'DELETE' }).catch(() => undefined)
    setPhase({ kind: 'idle' })
  }

  const busy = phase.kind === 'packing' || phase.kind === 'uploading' || phase.kind === 'processing' || phase.kind === 'choosing' || phase.kind === 'xray'
  const elapsed = phase.kind === 'processing' ? Math.floor((Date.now() - phase.since) / 1000) : 0

  return (
    <div className="home">
      <header className="home-top">
        <span className="home-brand">CT to 3D</span>
        {library && (
          <a className="home-back" href="/">
            My cases
          </a>
        )}
        <span className="home-ruo">Research use only. Not for diagnosis or surgical planning.</span>
      </header>
      <main className="home-main">
        <h1>Upload a CT scan. Get a 3D model.</h1>
        <p className="home-lede">Bones, organs, vessels and muscles are found automatically and shown in 3D, next to the original CT slices.</p>
        {!busy && !consent && (
          <p className="home-xray-hint" data-testid="xray-hint">
            {XRAY_ENTRY.hint}
          </p>
        )}

        {!busy && !consent && (
          <ConsentGate
            onAccept={(c) => {
              setConsent(c)
              window.scrollTo(0, 0) // the notice is long on a phone: start the upload choices at the top
            }}
          />
        )}
        {!busy && consent && (
          <div className="upload-choices">
            <section className="xray-entry" aria-labelledby="xray-entry-title" data-testid="xray-entry">
              <h2 id="xray-entry-title" className="xray-entry-title">
                {XRAY_ENTRY.title}
              </h2>
              <p className="drop-sub">{XRAY_ENTRY.sub}</p>
              <button className="primary xray-entry-button" onClick={() => xrayRef.current?.click()}>
                {XRAY_ENTRY.button}
              </button>
              <input ref={xrayRef} type="file" hidden accept={XRAY_ACCEPT} data-testid="xray-file" onChange={(e) => void start(takeFiles(e), false)} />
            </section>
            <div className="ct-entry">
            <h2 className="ct-entry-title">{XRAY_ENTRY.ctTitle}</h2>
            <div
              className={`drop ${drag ? 'over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault()
                setDrag(true)
              }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDrag(false)
                void start(Array.from(e.dataTransfer.files), false)
              }}
            >
              <p className="drop-title">Drop the scan here</p>
              <p className="drop-sub">DICOM folder or ZIP, NIfTI, NRRD, MetaImage, or a volume with paired files. Or a single X-ray: DICOM, PNG or JPEG.</p>
              <div className="drop-actions">
                <button className="primary" onClick={() => folderRef.current?.click()}>
                  Choose scan folder
                </button>
                <button onClick={() => fileRef.current?.click()}>
                  Choose a file
                </button>
              </div>
              <input
                ref={folderRef}
                type="file"
                hidden
                // @ts-expect-error non-standard but supported by all major browsers
                webkitdirectory=""
                multiple
                onChange={(e) => void start(takeFiles(e), true)}
              />
              <input ref={fileRef} type="file" hidden multiple accept=".zip,.nii,.gz,.nrrd,.nhdr,.mha,.mhd,.hdr,.img,.raw,.zraw,.dcm,.png,.jpg,.jpeg" onChange={(e) => void start(takeFiles(e), false)} />
            </div>
            <fieldset className="upload-modality">
              <legend>NIfTI, NRRD or MetaImage scan type:</legend>
              <label>
                <input type="radio" name="modality" value="CT" checked={modality === 'CT'} onChange={() => setModality('CT')} />
                CT
              </label>
              <label>
                <input type="radio" name="modality" value="MR" checked={modality === 'MR'} onChange={() => setModality('MR')} />
                MRI
              </label>
              <span className="home-try">DICOM scans are detected automatically. MRI is shown as images only, without a 3D model.</span>
            </fieldset>

            <p className="home-try">
              <a className="sample-link" href="/?result=demo/whole-skeleton/">
                Open the full-body skeletal CT reference
              </a>{' '}
              <a className="sample-link" href="/?result=demo/whole-skeleton/&mode=explain">
                Try the patient screen with it
              </a>{' '}
              (142 labelled bones from real whole-body CT; reference data, not emgmirror inference; elbow coverage is incomplete in the source scan)
            </p>
            <p className="home-try">Works best with thin-slice CT (1–2 mm). The 3D model shows the body parts the scan covers.</p>
            </div>
          </div>
        )}

        {phase.kind === 'xray' && (
          <div className="progress-card xray-confirm" data-testid="xray-confirm">
            <p className="pc-title">X-ray: {phase.file.name}</p>
            <p className="xray-warning" role="note" data-testid="xray-warning">
              {XRAY_WARNING}
            </p>
            <p className="pc-note">The X-ray is shown as a 2D image. No 3D model is built from it.</p>
            <RedactStep file={phase.file} onUpload={(blob, name) => void start([phase.file], false, { blob, name })} onCancel={() => setPhase({ kind: 'idle' })} />
          </div>
        )}
        {phase.kind === 'packing' && <Progress title={`Preparing ${phase.files} files`} />}
        {phase.kind === 'uploading' && <Progress title="Uploading" pct={phase.pct} />}
        {phase.kind === 'choosing' && (
          <SeriesPicker
            listing={phase.listing}
            choice={phase.choice}
            starting={phase.starting}
            onChoose={(choice) => setPhase({ ...phase, choice })}
            onConfirm={() => void confirmChoice()}
            onCancel={cancelChoice}
          />
        )}
        {phase.kind === 'processing' && (
          <div className="progress-card" role="status" aria-live="polite">
            <p className="pc-title">Working on your scan</p>
            <ol className="steps">
              {ORDER.map((s) => {
                const cur = ORDER.indexOf(phase.step)
                const me = ORDER.indexOf(s)
                const state = phase.step === 'received' ? 'todo' : me < cur ? 'done' : me === cur ? 'now' : 'todo'
                return (
                  <li key={s} className={state}>
                    {STEP_LABEL[s]}
                  </li>
                )
              })}
            </ol>
            <p className="pc-note">
              {phase.step === 'received' ? STEP_LABEL.received : 'This usually takes a few minutes.'} {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
            </p>
          </div>
        )}
        {phase.kind === 'failed' && (
          <div className="progress-card failed" role="alert">
            <p className="pc-title">That did not work</p>
            <p>{phase.message}</p>
            <button className="primary" onClick={() => setPhase({ kind: 'idle' })}>
              Try another scan
            </button>
          </div>
        )}
        <SharedWithMe />
      </main>
    </div>
  )
}

function SeriesPicker(p: {
  listing: SeriesListing
  choice: string
  starting: boolean
  onChoose: (id: string) => void
  onConfirm: () => void
  onCancel: () => void
}) {
  const usable = p.listing.candidates.filter((c) => c.usable && c.id !== null)
  const other = p.listing.candidates.filter((c) => !(c.usable && c.id !== null))
  const what = p.listing.kind === 'dicom' ? 'series' : 'volumes'
  return (
    <div className="progress-card series-picker" data-testid="series-picker">
      <p className="pc-title" id="series-picker-title">
        This upload has {usable.length} {what === 'series' ? 'series' : 'volumes'} that can be processed. Choose one.
      </p>
      <p className="pc-note series-hint">The recommended one is selected. Thin slices give the most detailed 3D model.</p>
      <div className="series-list" role="radiogroup" aria-labelledby="series-picker-title">
        {usable.map((c) => {
          const { title, detail } = describeCandidate(c)
          return (
            <label key={c.id} className={`series-option ${p.choice === c.id ? 'on' : ''}`}>
              <input type="radio" name="series" value={c.id!} checked={p.choice === c.id} disabled={p.starting} onChange={() => p.onChoose(c.id!)} />
              <span className="series-text">
                <span className="series-title">
                  {title}
                  {c.default && <span className="series-tag">Recommended</span>}
                </span>
                <span className="series-detail">{detail}</span>
              </span>
            </label>
          )
        })}
      </div>
      {other.length > 0 && (
        <details className="series-other">
          <summary>
            {other.length} other {other.length === 1 ? (what === 'series' ? 'series' : 'file') : what === 'series' ? 'series' : 'files'} cannot be processed
          </summary>
          <ul>
            {other.map((c, i) => (
              <li key={c.id ?? i}>
                {describeCandidate(c).title}: {c.problems.join('; ') || 'not a 3D volume'}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="drop-actions series-actions">
        <button className="primary" disabled={!p.choice || p.starting} onClick={p.onConfirm}>
          {p.starting ? 'Starting…' : 'Process this one'}
        </button>
        <button disabled={p.starting} onClick={p.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}

function Progress({ title, pct }: { title: string; pct?: number }) {
  return (
    <div className="progress-card" role="status" aria-live="polite">
      <p className="pc-title">{title}</p>
      <div className="bar">
        <span style={{ width: `${pct ?? 30}%` }} className={pct === undefined ? 'indeterminate' : ''} />
      </div>
      {pct !== undefined && <p className="pc-note">{pct}%</p>}
    </div>
  )
}
