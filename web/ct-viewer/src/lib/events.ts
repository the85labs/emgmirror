// Product analytics events (ANN-77 N8): "used only to show it here" stays true.
//
// An event carries ONLY: its name, a timestamp, the job id, and region / view / side values. Never image data,
// file names, DICOM header values (PatientName, ...) or free text. `emit` enforces this: any other key is dropped,
// and an allowed key whose value does not have the expected shape is dropped too (so a header value cannot hide
// in `region`). There is no server-side sink yet: events go to an in-page log (`window.__ctvEvents`) and a
// `ctv-event` DOM event that a future sink can listen to.

export const EVENT_NAMES = ['notice_shown', 'consent_given', 'age_blocked', 'upload_started', 'result_opened', 'region_selected'] as const
export type EventName = (typeof EVENT_NAMES)[number]

export interface AnalyticsEvent {
  name: EventName
  /** ISO 8601, set by `emit` */
  ts: string
  job_id?: string
  region?: string
  view?: string
  side?: string
}

export type EventProps = Partial<Pick<AnalyticsEvent, 'job_id' | 'region' | 'view' | 'side'>>

/** The allowlist: every key an event may carry besides its name and timestamp, with the shape its value must have. */
const ALLOWED: Record<keyof EventProps, RegExp> = {
  job_id: /^[0-9a-f]{24}$/,
  // short machine tokens only (e.g. "knee", "left_femur", "ap", "lateral", "left"): no spaces, no ^ or digits-only ids
  region: /^[a-z][a-z_]{0,39}$/,
  view: /^[a-z][a-z_]{0,19}$/,
  side: /^(left|right|bilateral|none|unknown)$/,
}

const MAX_LOG = 200

/** Keep only allowlisted keys with well-formed values. Exported for tests. */
export function sanitize(name: string, props: Record<string, unknown> = {}, now: Date = new Date()): AnalyticsEvent | null {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) return null
  const ev: AnalyticsEvent = { name: name as EventName, ts: now.toISOString() }
  for (const key of Object.keys(ALLOWED) as (keyof EventProps)[]) {
    const v = props[key]
    if (typeof v === 'string' && ALLOWED[key].test(v)) ev[key] = v
  }
  return ev
}

/** Record one analytics event. Unknown names are ignored; unknown keys and malformed values are dropped. */
export function emit(name: EventName, props: EventProps = {}): AnalyticsEvent | null {
  const ev = sanitize(name, props as Record<string, unknown>)
  if (!ev || typeof window === 'undefined') return ev
  const w = window as unknown as { __ctvEvents?: AnalyticsEvent[] }
  const log = (w.__ctvEvents ??= [])
  log.push(ev)
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
  window.dispatchEvent(new CustomEvent('ctv-event', { detail: ev }))
  return ev
}
