import { useState } from 'react'
import { retryJob, type JobStatus } from '../lib/manifest'
import { COPY, XRAY_COPY, XRAY_REFUSALS } from './copy'

interface Props {
  job: string
  status: JobStatus
  /** title shown above the message; defaults by error class */
  title?: string
  /** extra line under the message, e.g. that the volume and slices are still available */
  note?: string
  /** called after the server accepted the retry */
  onRetried: () => void
  /** an X-ray job: X-ray wording for the way out, never the CT "Upload a different series" */
  xray?: boolean
}

/** Failed-job state: the server's plain message, its suggested action, Retry and Upload a different series. */
export default function JobFailed({ job, status, title, note, onRetried, xray: xrayJob }: Props) {
  const [busy, setBusy] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const refused = status.error_class === 'input_refused'
  const canRetry = status.retryable !== false && !refused
  // an X-ray the server refused (ANN-67 E5, E8, E11, P4): its message already says what to do; no CT wording
  const xray = !!xrayJob || (refused && !!status.error && XRAY_REFUSALS.has(status.error))

  async function retry() {
    setBusy(true)
    setRetryError(null)
    try {
      await retryJob(job)
      onRetried()
    } catch (e) {
      setRetryError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <div className="job-failed" data-testid="job-failed" data-error-class={status.error_class ?? 'unknown'}>
      <p className="mp-title">{title ?? (refused ? COPY.jobRefusedTitle : COPY.jobFailedTitle)}</p>
      {status.error && <p data-testid="job-error">{status.error}</p>}
      {status.action && !(xray && refused) && (
        <p className="mp-step">
          {COPY.jobSuggested} {status.action}
        </p>
      )}
      {note && <p>{note}</p>}
      <div className="job-actions">
        {canRetry && (
          <button className="primary" onClick={() => void retry()} disabled={busy}>
            {busy ? COPY.jobRetrying : COPY.jobRetry}
          </button>
        )}
        <a className="button-link" href="/?upload=1">
          {xray ? XRAY_COPY.uploadAnother : COPY.jobUploadDifferent}
        </a>
      </div>
      {retryError && <p role="alert">{retryError}</p>}
    </div>
  )
}
