import { useState } from 'react'
import { retryJob, type JobStatus } from '../lib/manifest'
import { ERROR_COPY } from '../xray/copy'
import { COPY } from './copy'

interface Props {
  job: string
  status: JobStatus
  /** title shown above the message; defaults by error class */
  title?: string
  /** extra line under the message, e.g. that the volume and slices are still available */
  note?: string
  /** called after the server accepted the retry */
  onRetried: () => void
}

/** Failed-job state: the server's plain message, its suggested action, Retry and Upload a different series. */
export default function JobFailed({ job, status, title, note, onRetried }: Props) {
  const [busy, setBusy] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const refused = status.error_class === 'input_refused'
  const canRetry = status.retryable !== false && !refused
  // X-ray failures (ANN-67 E5, E8, E11): the AC copy for a known error_code replaces the server's text
  const xrayCopy = status.error_code ? ERROR_COPY[status.error_code] : undefined
  const message = xrayCopy ?? status.error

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
    <div className="job-failed" data-testid="job-failed" data-error-class={status.error_class ?? 'unknown'} data-error-code={status.error_code}>
      <p className="mp-title">{title ?? (refused ? COPY.jobRefusedTitle : COPY.jobFailedTitle)}</p>
      {message && <p data-testid="job-error">{message}</p>}
      {status.action && (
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
        <a className="button-link" href="/">
          {COPY.jobUploadDifferent}
        </a>
      </div>
      {retryError && <p role="alert">{retryError}</p>}
    </div>
  )
}
