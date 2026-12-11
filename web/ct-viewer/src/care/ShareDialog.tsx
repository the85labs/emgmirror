import { useEffect, useRef, useState } from 'react'
import { CARE } from './copy'
import { addGrant, caseUrl, listGrants, listSharedWithMe, rememberedEmail, removeGrant, sharingEnabled, type Grant, type SharedCase } from './share'

/** "Share for second opinion" (owner only, ANN-86): grant and revoke read-only access to this case. */
export default function ShareDialog({ job }: { job: string }) {
  const [open, setOpen] = useState(false)
  const [grants, setGrants] = useState<Grant[]>([])
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null)
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    if (!open && d.open) d.close()
  }, [open])

  async function refresh() {
    try {
      setGrants(await listGrants(job))
    } catch (e) {
      setMsg({ text: (e as Error).message, error: true })
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      await addGrant(job, email)
      setEmail('')
      setMsg({ text: CARE.shareDone, error: false })
      await refresh()
    } catch (err) {
      setMsg({ text: (err as Error).message, error: true })
    } finally {
      setBusy(false)
    }
  }

  async function revoke(g: Grant) {
    setBusy(true)
    setMsg(null)
    try {
      await removeGrant(job, g.grantee)
      setMsg({ text: CARE.shareRevoked, error: false })
      await refresh()
    } catch (err) {
      setMsg({ text: (err as Error).message, error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        className="ghost"
        data-testid="share-open"
        onClick={() => {
          setMsg(null)
          setOpen(true)
          void refresh()
        }}
      >
        {CARE.shareButton}
      </button>
      <dialog ref={ref} className="share-dialog" aria-labelledby="share-title" onClose={() => setOpen(false)} onCancel={() => setOpen(false)} data-testid="share-dialog">
        <h2 id="share-title">{CARE.shareTitle}</h2>
        <p>{CARE.shareIntro}</p>
        <form onSubmit={(e) => void submit(e)} className="share-form">
          <label className="field">
            <span>{CARE.shareEmail}</span>
            <input type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <button className="primary" type="submit" disabled={busy || !email.trim()}>
            {busy ? CARE.shareBusy : CARE.shareSubmit}
          </button>
        </form>
        {msg && (
          <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'share-error' : 'share-ok'}>
            {msg.text}
          </p>
        )}
        <h3>{CARE.shareListTitle}</h3>
        {grants.length === 0 ? (
          <p data-testid="share-none">{CARE.shareNone}</p>
        ) : (
          <ul className="share-list" data-testid="share-list">
            {grants.map((g) => (
              <li key={g.grantee}>
                <span>
                  {rememberedEmail(job, g.grantee) ?? CARE.shareUnknown(g.grantee)}
                  {g.granted_at ? <small> {CARE.shareSince(new Date(g.granted_at * 1000).toISOString())}</small> : null}
                </span>
                <button onClick={() => void revoke(g)} disabled={busy}>
                  {CARE.shareRevoke}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="job-actions">
          <button onClick={() => setOpen(false)} autoFocus>
            {CARE.shareClose}
          </button>
        </div>
      </dialog>
    </>
  )
}

/** Banner for a grantee viewing a case shared with them. */
export function SharedBanner() {
  return (
    <div className="shared-banner" role="note" data-testid="shared-banner">
      {CARE.sharedBanner}
    </div>
  )
}

/**
 * "Shared with me" (ANN-86). The case library (DW-1) lists these cases from `GET /api/shared`; until it is
 * merged the upload page shows this simple list. Renders nothing when sharing is off or nothing is shared.
 */
export function SharedWithMe() {
  const [cases, setCases] = useState<SharedCase[] | null>(null)
  useEffect(() => {
    let live = true
    void (async () => {
      if (!(await sharingEnabled())) return
      const c = await listSharedWithMe()
      if (live) setCases(c)
    })()
    return () => {
      live = false
    }
  }, [])
  if (cases === null) return null
  return (
    <section className="shared-with-me" aria-labelledby="shared-title" data-testid="shared-with-me">
      <h2 id="shared-title">{CARE.sharedWithMe}</h2>
      {cases.length === 0 ? (
        <p>{CARE.sharedEmpty}</p>
      ) : (
        <ul>
          {cases.map((c) => (
            <li key={c.job}>
              <span>{CARE.sharedItem(c.kind ?? 'Case', c.granted_at ? new Date(c.granted_at * 1000).toISOString() : null)}</span>
              <a className="button-link" href={caseUrl(c.job)}>
                {CARE.sharedOpen}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
