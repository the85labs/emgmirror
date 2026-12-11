import { useCallback, useEffect, useMemo, useState } from 'react'
import { join, type Manifest } from '../lib/manifest'
import DeleteJob from '../ui/DeleteJob'
import { XRAY_COPY as C, XRAY_NOTICE_COPY } from '../ui/copy'
import { confirmXray, jobOf, orientationRow, physicalAspect, storedConfirms, xrayImage, xrayInfo, type Choice, type Confirmed } from './api'
import { loadVocabulary, type Vocabulary } from './vocab'
import XrayConfirm from './XrayConfirm'
import XrayViewer, { type Mode } from './XrayViewer'
import { rememberView, requestedView } from '../cases/api'
import './xray.css'

/**
 * Result page of a single X-ray (`kind: "xray_2d"`): the confirm form first (ANN-67 §A), then, only after Confirm,
 * the reference skeleton with the region highlighted and the X-ray image (§B-§D). One flow and one skeleton for
 * everyone: there is no role choice. The body areas come from the server (`GET /api/xray/regions`), the one
 * vocabulary the resolver also reads. A reload after Confirm reopens the confirmed view (the manifest keeps it).
 */
/** `caseJob`: the job opened from the case library (ANN-82); its last X-ray mode is restored and remembered. */
export default function XrayResult({ base, manifest, job, onDeleted, caseJob }: { base: string; manifest: Manifest; job?: string | null; onDeleted?: (at: string) => void; caseJob?: string | null }) {
  const [initialMode] = useState<Mode | undefined>(() => {
    const v = requestedView()
    return v?.startsWith('xray:') ? (v.slice(5) as Mode) : undefined
  })
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
  }, [])
  const x = xrayInfo(manifest)
  const image = xrayImage(manifest)
  const imageUrl = join(base, image.file)
  const jobId = jobOf(base, job ?? null)
  const codes = x.notices ?? []
  // general notices (E6, E7, E9, E10) shown before display, from the server codes; older results list plain warnings
  const notices = useMemo(() => {
    const out = codes.map((c) => XRAY_NOTICE_COPY[c]).filter((s): s is string => !!s)
    if (!x.notices) for (const w of manifest.warnings ?? []) if (!out.includes(w)) out.push(w)
    if (x.is_photo && !out.includes(C.e9PhonePhoto) && !x.notices) out.push(C.e9PhonePhoto)
    return out
  }, [codes, x.notices, x.is_photo, manifest.warnings])
  const orientationMissing = x.notices ? codes.includes('orientation_missing') : !orientationRow(x).row
  const stored = useMemo(() => storedConfirms(manifest), [manifest])
  const [confirmed, setConfirmed] = useState<Confirmed | null>(stored.confirmed)
  const [history, setHistory] = useState<Confirmed[]>(stored.history)
  const [vocab, setVocab] = useState<Vocabulary | null>(null)
  const [vocabFailed, setVocabFailed] = useState(false)
  const fetchVocab = useCallback(() => {
    setVocabFailed(false)
    loadVocabulary().then(setVocab, () => setVocabFailed(true))
  }, [])
  useEffect(fetchVocab, [fetchVocab])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(c: Choice) {
    setBusy(true)
    setError(null)
    try {
      if (!c.region) {
        // out of MVP (E2): nothing to place on the body, so nothing is recorded; the image is shown side by side
        const local: Confirmed = { ...c, by: 'user', at: new Date().toISOString() }
        setConfirmed(local)
      } else {
        if (!jobId) throw new Error('')
        const r = await confirmXray(jobId, c)
        setConfirmed(r.xray_confirmed)
        setHistory((h) => [...h, r.xray_confirmed]) // the server appends the same entry to intake.json
      }
    } catch (e) {
      setError((e as Error).message || C.confirmFailed)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="xray-result" data-testid="xray-result">
      <header>
        <span className="xray-label">2D X-ray</span>
        <span className="xray-ruo">For research and education only.</span>
        {caseJob && (
          <a className="xray-cases" href="/">
            My cases
          </a>
        )}
        {job && onDeleted && <DeleteJob job={job} onDeleted={onDeleted} />}
      </header>
      <main id="main">
        {notices.length > 0 && !confirmed && (
          <ul className="xray-warnings" role="note" aria-label="Notes about this image" data-testid="scan-warnings">
            {notices.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        {!vocab ? (
          vocabFailed ? (
            <div className="xc" role="alert" data-testid="xray-vocab-failed">
              <p>{C.vocabFailed}</p>
              <button type="button" onClick={fetchVocab}>
                {C.retry}
              </button>
            </div>
          ) : (
            <p className="xray-note" role="status">
              {C.vocabLoading}
            </p>
          )
        ) : !confirmed ? (
          <>
            <XrayConfirm
              vocab={vocab}
              imageUrl={imageUrl}
              xray={x}
              notices={codes}
              busy={busy}
              error={error}
              onConfirm={(v) => void save({ ...v, flipped: false })}
            />
            {manifest.reference_anatomy?.note && <p className="xray-note">{manifest.reference_anatomy.note}</p>}
          </>
        ) : (
          <XrayViewer
            vocab={vocab}
            imageUrl={imageUrl}
            aspect={physicalAspect(manifest)}
            orientation={orientationRow(x)}
            isPhoto={!!x.is_photo}
            orientationMissing={orientationMissing}
            notices={notices}
            confirmed={confirmed}
            history={history}
            busy={busy}
            error={error}
            onChange={(c) => void save(c)}
            initialMode={initialMode}
            onModeChange={caseJob ? (m) => rememberView(caseJob, `xray:${m}`) : undefined}
          />
        )}
        <p className="xray-note">
          <a href="/?upload=1">{C.uploadAnother}</a>
        </p>
      </main>
    </div>
  )
}
