import { useEffect, useState } from 'react'
import { COPY } from './copy'

// Footer build tag (ANN-68): the commit the hosted app was built from, read from GET /api/version.
// Renders nothing when the API is absent (static hosting, vite preview) or the build has no SHA.
type VersionInfo = { sha: string; build_time?: string }

const SHA = /^[0-9a-f]{7,40}$/

export default function VersionTag() {
  const [info, setInfo] = useState<VersionInfo | null>(null)
  useEffect(() => {
    let live = true
    fetch('/api/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((v: unknown) => {
        const sha = (v as VersionInfo | null)?.sha
        if (live && typeof sha === 'string' && SHA.test(sha)) setInfo(v as VersionInfo)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])
  if (!info) return null
  return (
    <span className="version" data-testid="app-version" title={COPY.versionTitle(info.sha, info.build_time ?? '')}>
      {COPY.versionTag(info.sha.slice(0, 7))}
    </span>
  )
}
