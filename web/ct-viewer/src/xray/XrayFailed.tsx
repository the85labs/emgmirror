import { useEffect, type ReactNode } from 'react'
import type { JobStatus } from '../lib/manifest'
import DeleteJob from '../ui/DeleteJob'
import JobFailed from '../ui/JobFailed'
import { XRAY_COPY as C, XRAY_REFUSALS } from '../ui/copy'
import './xray.css'

/** A job status that belongs on the X-ray pages: the server marked it an X-ray, or refused it with X-ray copy. */
export function isXrayJob(st: JobStatus | null | undefined): boolean {
  return !!st && (st.kind === 'xray' || (st.state === 'failed' && !!st.error && XRAY_REFUSALS.has(st.error)))
}

/** The X-ray page frame (dark page, "2D X-ray" header, Delete): no CT tabs, toolbars or CT footer copy. */
export function XrayFrame({ job, caseJob, onDeleted, testId, children }: { job?: string | null; caseJob?: string | null; onDeleted?: (at: string) => void; testId: string; children: ReactNode }) {
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
  }, [])
  return (
    <div className="xray-result" data-testid={testId}>
      <header>
        <span className="xray-label">{C.frameLabel}</span>
        <span className="xray-ruo">{C.frameNote}</span>
        {caseJob && (
          <a className="xray-cases" href="/">
            My cases
          </a>
        )}
        {job && onDeleted && <DeleteJob job={job} onDeleted={onDeleted} />}
      </header>
      <main id="main">{children}</main>
    </div>
  )
}

/** An X-ray job that failed or was refused (Demo 003): the server's message in the X-ray frame, with a way on. */
export default function XrayFailed({ job, status, onDeleted, onRetried }: { job: string; status: JobStatus; onDeleted: (at: string) => void; onRetried: () => void }) {
  return (
    <XrayFrame job={job} caseJob={job} onDeleted={onDeleted} testId="xray-failed">
      <div className="xc xray-failed" role="alert">
        <JobFailed job={job} status={status} title={C.failedTitle} note={C.failedNote} onRetried={onRetried} xray />
      </div>
    </XrayFrame>
  )
}

/** While an X-ray result opens: the X-ray frame, so the CT viewer never flashes up first. */
export function XrayOpening({ job, onDeleted }: { job: string; onDeleted: (at: string) => void }) {
  return (
    <XrayFrame job={job} onDeleted={onDeleted} testId="xray-opening">
      <p className="xray-note" role="status">
        {C.opening}
      </p>
    </XrayFrame>
  )
}
