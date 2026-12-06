import { useEffect, useRef, useState } from 'react'
import { emit } from '../lib/events'
import { loadConfig } from '../lib/jobs'
import { NOTICE, NOTICE_VERSION, retentionPeriod, withContact } from './noticeCopy'

/** What the user agreed to, sent with every job (`POST /api/jobs?consent_at=…&notice_version=…`). */
export interface ConsentRecord {
  consent_at: string
  notice_version: string
}

/** Server settings the notice renders (`GET /api/config`): the retention sweeper's period and the contact. */
export interface NoticeConfig {
  retention_days: number | null
  grievance_contact: string | null
}

const NO_CONFIG: NoticeConfig = { retention_days: null, grievance_contact: null }

/** The notice's view of the shared app config (`loadConfig`); anything missing or malformed shows no period. */
async function loadNoticeConfig(): Promise<NoticeConfig> {
  const c = await loadConfig()
  if (!c) return NO_CONFIG
  return {
    retention_days: typeof c.retention_days === 'number' ? c.retention_days : null,
    grievance_contact: typeof c.grievance_contact === 'string' ? c.grievance_contact : null,
  }
}

/**
 * Notice and consent before any upload (ANN-77). Every upload entry point renders this first; the file picker is
 * not mounted until `onAccept` has been called. Two ticks, both unticked by default: consent, and the 18+ statement.
 * "No, or I don't know" leads to a block screen; nothing is sent to the upload endpoints from here.
 */
export default function ConsentGate({ onAccept }: { onAccept: (c: ConsentRecord) => void }) {
  const [consent, setConsent] = useState(false)
  const [adult, setAdult] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [config, setConfig] = useState<NoticeConfig>(NO_CONFIG)
  const blockRef = useRef<HTMLHeadingElement>(null)
  const noticeRef = useRef<HTMLHeadingElement>(null)
  const returning = useRef(false)

  useEffect(() => {
    let live = true
    void loadNoticeConfig().then((c) => live && setConfig(c))
    emit('notice_shown')
    return () => {
      live = false
    }
  }, [])

  // move focus with the screen change so keyboard and screen-reader users land on the new heading
  useEffect(() => {
    if (blocked) blockRef.current?.focus()
    else if (returning.current) noticeRef.current?.focus()
  }, [blocked])

  const period = retentionPeriod(config.retention_days)
  const ready = consent && adult

  if (blocked) {
    return (
      <section className="consent-gate consent-blocked" aria-labelledby="consent-blocked-title" data-testid="consent-blocked">
        <h2 id="consent-blocked-title" ref={blockRef} tabIndex={-1}>
          {NOTICE.blockedTitle}
        </h2>
        <p>{NOTICE.blocked}</p>
        <button
          onClick={() => {
            returning.current = true
            setAdult(false)
            setBlocked(false)
          }}
        >
          {NOTICE.blockedBack}
        </button>
      </section>
    )
  }

  return (
    <section className="consent-gate" aria-labelledby="consent-title" data-testid="consent-gate">
      <h2 id="consent-title" ref={noticeRef} tabIndex={-1}>
        {NOTICE.title}
      </h2>
      <p className="consent-intro">{NOTICE.intro}</p>
      <div className="consent-notice" data-testid="notice-text">
        {NOTICE.sections.map((s) => (
          <div key={s.heading} className="consent-section">
            <h3>{s.heading}</h3>
            <p>{withContact(s.body, config.grievance_contact)}</p>
          </div>
        ))}
        {period && (
          <p className="consent-retention" data-testid="notice-retention">
            {NOTICE.retention(period)}
          </p>
        )}
      </div>
      <form
        className="consent-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!ready) return
          emit('consent_given')
          onAccept({ consent_at: new Date().toISOString(), notice_version: NOTICE_VERSION })
        }}
      >
        <label className="consent">
          <input type="checkbox" name="consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>{NOTICE.consentTick}</span>
        </label>
        <label className="consent">
          <input type="checkbox" name="adult" checked={adult} onChange={(e) => setAdult(e.target.checked)} />
          <span>{NOTICE.ageTick}</span>
        </label>
        <div className="drop-actions consent-actions">
          <button type="submit" className="primary" disabled={!ready} aria-describedby={ready ? undefined : 'consent-hint'}>
            {NOTICE.continue}
          </button>
          <button
            type="button"
            aria-describedby="consent-not-adult-hint"
            onClick={() => {
              emit('age_blocked')
              setBlocked(true)
            }}
          >
            {NOTICE.notAdult}
          </button>
        </div>
        {!ready && (
          <p id="consent-hint" className="consent-hint">
            {NOTICE.continueHint}
          </p>
        )}
        <p id="consent-not-adult-hint" className="consent-hint">
          {NOTICE.notAdultHint}
        </p>
      </form>
    </section>
  )
}
