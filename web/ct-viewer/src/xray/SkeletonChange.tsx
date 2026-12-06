import { useEffect, useState } from 'react'
import { XRAY_COPY } from './copy'
import { confirmImage, type Highlight, type Side, type XrayImage, type XrayReferenceManifest } from './contract'

/**
 * ANN-67 X5 (OWNER: X5), AC B4. Change the body area or side AFTER viewing.
 * The new highlight is drawn at once from `manifest.regions` (a pure lookup, design section 1), then saved with
 * the confirm API, whose answer (new `revision`, server highlight) replaces the local one. On an error the
 * previous image comes back, so the view never shows a choice the server did not accept.
 */
export default function SkeletonChange(props: {
  job: string
  manifest: XrayReferenceManifest
  image: XrayImage
  onChange: (image: XrayImage) => void
}) {
  const { job, manifest, image, onChange } = props
  const confirmed = image.confirmed
  const [region, setRegion] = useState<string>(confirmed?.region ?? '')
  const [needSide, setNeedSide] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setRegion(confirmed?.region ?? '')
  }, [confirmed?.region])

  if (!confirmed) return null
  const reg = manifest.regions.find((r) => r.id === region) ?? null
  const sided = reg?.laterality === 'required'
  const currentSide = region === confirmed.region ? confirmed.side : null

  function apply(regionId: string, side: Side | null) {
    const r = manifest.regions.find((x) => x.id === regionId)
    if (!r || !confirmed) return
    if (r.laterality === 'required' && !side) {
      setNeedSide(true) // no default side (A4 rule applies here too)
      return
    }
    setNeedSide(false)
    setError(null)
    const s: Side | null = r.laterality === 'none' ? null : side
    const view = confirmed.view
    const onBody = view === 'AP' || view === 'PA' || view === 'LAT'
    const highlight: Highlight = {
      region_id: r.id,
      side: s,
      view,
      placement: onBody ? 'on_body' : 'side_by_side',
      bones: r.bones[s ?? 'none'] ?? [],
      partial: r.partial,
      note_keys: r.partial ? ['elbow_partial'] : [],
      source: { region: 'user', view: confirmed.region === null ? 'user' : (image.highlight?.source.view ?? 'user'), side: s ? 'user' : null },
    }
    const previous = image
    // Only the highlight is optimistic. `confirmed` (revision, overrides) changes with the server's answer, so About
    // sees one revision step per saved change and records it (B4).
    onChange({ ...image, highlight })
    setBusy(true)
    confirmImage(job, image.index, { region: r.id, view, side: s })
      .then((img) => onChange(img))
      .catch((e: Error) => {
        setError(e.message)
        onChange(previous)
      })
      .finally(() => setBusy(false))
  }

  return (
    <form className="xray-change" data-testid="xray-change" aria-label="Change body area or side" onSubmit={(e) => e.preventDefault()}>
      <label className="xray-change-region">
        Body area
        <select
          value={region}
          data-testid="xray-change-region"
          disabled={busy}
          onChange={(e) => {
            const id = e.target.value
            setRegion(id)
            const r = manifest.regions.find((x) => x.id === id)
            if (r?.laterality === 'none') apply(id, null)
            else setNeedSide(true)
          }}
        >
          {confirmed.region === null && <option value="">Choose…</option>}
          {manifest.regions.map((r) => (
            <option key={r.id} value={r.id}>
              {r.display}
            </option>
          ))}
        </select>
      </label>
      {sided && (
        <div className="xray-change-side" role="group" aria-label="Side">
          {(['L', 'R', 'B'] as Side[]).map((s) => (
            <button
              key={s}
              type="button"
              className="xray-btn"
              aria-pressed={currentSide === s && !needSide}
              data-testid={`xray-change-side-${s}`}
              disabled={busy}
              onClick={() => apply(region, s)}
            >
              {s === 'L' ? 'Left' : s === 'R' ? 'Right' : 'Both'}
            </button>
          ))}
        </div>
      )}
      {needSide && sided && (
        <p className="xray-change-hint" role="status">
          {XRAY_COPY.e3SideMissing}
        </p>
      )}
      {error && (
        <p className="xray-change-hint xray-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}
