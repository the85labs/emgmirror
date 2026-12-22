// Second-opinion access client (ANN-86 DW-5). Server side: emgmirror.ctapp.sharing, behind CTAPP_SHARING=1.
// The server stores only a hash of the colleague's e-mail. So the owner's list can name people, the e-mail an
// owner typed is remembered in this browser only (one localStorage key per case, cleared by `forgetJob`).

export interface Grant {
  grantee: string
  granted_at: number | null
}

export interface SharedCase {
  job: string
  kind: string | null
  state: string | null
  created: number | null
  granted_at: number | null
}

async function detail(r: Response): Promise<string> {
  const j = await r.json().catch(() => ({}))
  return (j as { detail?: string }).detail || `HTTP ${r.status}`
}

/** True when the server has second-opinion sharing switched on (`GET /api/config` `sharing`). */
export async function sharingEnabled(): Promise<boolean> {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' })
    return r.ok && (await r.json()).sharing === true
  } catch {
    return false
  }
}

export async function listGrants(job: string): Promise<Grant[]> {
  const r = await fetch(`/api/jobs/${job}/shares`, { cache: 'no-store' })
  if (!r.ok) throw new Error(await detail(r))
  return ((await r.json()) as { shares: Grant[] }).shares
}

export async function addGrant(job: string, email: string): Promise<Grant> {
  const r = await fetch(`/api/jobs/${job}/shares`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  if (!r.ok) throw new Error(await detail(r))
  const g = ((await r.json()) as { share: Grant }).share
  rememberEmail(job, g.grantee, email.trim())
  return g
}

export async function removeGrant(job: string, grantee: string): Promise<void> {
  const r = await fetch(`/api/jobs/${job}/shares?grantee=${encodeURIComponent(grantee)}`, { method: 'DELETE', cache: 'no-store' })
  if (!r.ok && r.status !== 404) throw new Error(await detail(r))
  try {
    localStorage.removeItem(emailKey(job, grantee))
  } catch {
    /* storage unavailable */
  }
}

/** `GET /api/shared`: cases other people shared with me; empty when sharing is off or the server is not reachable. */
export async function listSharedWithMe(): Promise<SharedCase[]> {
  try {
    const r = await fetch('/api/shared', { cache: 'no-store' })
    if (!r.ok) return []
    return ((await r.json()) as { cases: SharedCase[] }).cases
  } catch {
    return []
  }
}

const emailKey = (job: string, grantee: string) => `ctv-share-email:${job}:${grantee}`

function rememberEmail(job: string, grantee: string, email: string) {
  try {
    localStorage.setItem(emailKey(job, grantee), email)
  } catch {
    /* storage unavailable: the list shows a short code instead */
  }
}

export function rememberedEmail(job: string, grantee: string): string | null {
  try {
    return localStorage.getItem(emailKey(job, grantee))
  } catch {
    return null
  }
}

/** Address of the viewer for a case (owner or grantee): the same result URL either way. */
export const caseUrl = (job: string) => `/?result=${encodeURIComponent(`/results/${job}/`)}&job=${job}`
