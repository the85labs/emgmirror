import { useEffect, useRef, useState } from 'react'
import { deleteJob, forgetJob, uploadName } from '../lib/jobs'
import { loadJob } from '../lib/manifest'
import { COPY } from './copy'

interface Props {
  job: string
  /** called with the server's deletion time once the upload is gone and local copies are cleared */
  onDeleted: (deletedAt: string) => void
  className?: string
}

/** "Delete upload" with a confirmation dialog that names the upload and says it cannot be undone (ANN-30). */
export default function DeleteJob({ job, onDeleted, className }: Props) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [label, setLabel] = useState(() => COPY.deleteUploadName(uploadName(job), null, null))
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  async function openDialog() {
    setError(null)
    setOpen(true)
    const st = (await loadJob(job).catch(() => null)) as { kind?: string; modality_hint?: string; created?: number } | null
    const kind = COPY.kindLabel(st?.kind ?? st?.modality_hint)
    const created = typeof st?.created === 'number' ? new Date(st.created * 1000).toISOString() : null
    setLabel(COPY.deleteUploadName(uploadName(job), kind, created))
  }

  async function confirm() {
    setBusy(true)
    setError(null)
    try {
      const deletedAt = await deleteJob(job)
      await forgetJob(job)
      setOpen(false)
      onDeleted(deletedAt)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <>
      <button className={className ?? 'ghost danger'} onClick={() => void openDialog()} data-testid="delete-upload">
        {COPY.deleteButton}
      </button>
      <dialog ref={ref} className="confirm-delete" aria-labelledby="del-title" aria-describedby="del-body" onClose={() => setOpen(false)} onCancel={() => setOpen(false)} data-testid="delete-dialog">
        <h2 id="del-title">{COPY.deleteTitle}</h2>
        <p className="del-name" data-testid="delete-name">
          {label}
        </p>
        <p id="del-body">{COPY.deleteBody}</p>
        {error && <p role="alert">{error}</p>}
        <div className="job-actions">
          <button onClick={() => setOpen(false)} disabled={busy} autoFocus>
            {COPY.deleteCancel}
          </button>
          <button className="primary danger" onClick={() => void confirm()} disabled={busy}>
            {busy ? COPY.deleteBusy : COPY.deleteConfirm}
          </button>
        </div>
      </dialog>
    </>
  )
}

/** What the viewer shows instead of the upload once it is deleted. */
export function Deleted({ deletedAt }: { deletedAt: string }) {
  useEffect(() => {
    document.title = COPY.deletedTitle
  }, [])
  return (
    <div className="deleted-notice" role="status" data-testid="deleted-notice">
      <h1>{COPY.deletedTitle}</h1>
      <p>
        <time dateTime={deletedAt}>{COPY.deletedAt(deletedAt)}</time>
      </p>
      <p>
        <a className="button-link" href="/?upload=1">
          {COPY.deletedNext}
        </a>
      </p>
    </div>
  )
}
