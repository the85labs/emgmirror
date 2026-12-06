import { useId, useMemo, useState, type FormEvent } from 'react'
import { join } from '../lib/manifest'
import { confirmImage, type Side, type View, type XrayImage, type XrayReferenceManifest } from './contract'
import { sideName, WARNING_COPY, XRAY_COPY } from './copy'
import { CONFIRM_COPY, VIEW_NAMES } from './confirmCopy'
import './confirm.css'

const VIEW_ORDER: View[] = ['AP', 'PA', 'LAT', 'OBL', 'OTHER']
const SIDE_ORDER: Side[] = ['L', 'R', 'B']

/** Fill `{name}` placeholders in a copy string. */
const fill = (template: string, vars: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '')

/**
 * ANN-67 X4 (OWNER: X4). Body area / View / Side form for `images[0]` (ACs A1–A6, E1–E4, E10 notes).
 *
 * Rules:
 * - The Body area options are `manifest.regions` (server-read from the ANN-66 vocabulary), never a web copy (A1).
 * - Side is shown only for regions with `laterality: "required"` (A2). There is never a default side: only a side
 *   read from the file is pre-selected, and a missing / "U" / conflicting side starts empty and required (A4, E3, E4).
 * - Values read from the file carry a "from the file" tag; free-text hints are offered as a suggestion only and never
 *   pre-selected (A3).
 * - Nothing unlocks until the user presses Confirm, even when every field is pre-filled (A5): the shell renders the
 *   3D view only after `onConfirmed` gives it an image with `confirmed` set.
 */

const NONE = '__none__' // "None of these": confirmed with region null → side by side, nothing highlighted (E2)

type Field = 'region' | 'view' | 'side'

export default function ConfirmForm(props: {
  job: string
  manifest: XrayReferenceManifest
  image: XrayImage
  onConfirmed: (image: XrayImage) => void
  /** Result folder (for the thumbnail). Defaults to the viewer's `?result=` parameter. */
  base?: string
}) {
  const { job, manifest, image, onConfirmed } = props
  const base = props.base ?? new URLSearchParams(location.search).get('result') ?? ''
  const pre = image.prefill
  const regions = manifest.regions
  const id = useId()

  const [region, setRegion] = useState<string>(pre.region ?? (pre.out_of_mvp ? NONE : ''))
  const [view, setView] = useState<View | ''>(pre.view !== 'unknown' ? pre.view : '')
  const [side, setSide] = useState<Side | ''>(pre.side ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const chosen = regions.find((r) => r.id === region) ?? null
  const sided = chosen?.laterality === 'required'
  const ready = region !== '' && view !== '' && (!sided || side !== '')

  /** "from the file": the value shown is the one the server read from a tag (never a free-text suggestion). */
  const fromFile = (field: Field, value: string) => pre.source[field] !== null && pre[field] !== null && pre[field] === value

  // E4: the two laterality tags disagree, or the user picked a side other than the one in the file
  const tagConflict = pre.conflict?.side ?? null
  const fileSides = useMemo(() => {
    if (tagConflict) return [tagConflict.ImageLaterality, tagConflict.Laterality]
    return pre.source.side !== null && pre.side ? [pre.side] : []
  }, [tagConflict, pre.source.side, pre.side])
  const otherFileSide = sided && side !== '' ? fileSides.find((s) => s !== side) : undefined

  const suggestion = pre.suggested
  const suggestionParts = [
    suggestion.region ? (regions.find((r) => r.id === suggestion.region)?.display ?? null) : null,
    suggestion.view && suggestion.view in VIEW_NAMES ? VIEW_NAMES[suggestion.view as View] : null,
    suggestion.side ? sideName(suggestion.side) : null,
  ].filter((x): x is string => !!x)

  function applySuggestion() {
    if (suggestion.region && regions.some((r) => r.id === suggestion.region)) chooseRegion(suggestion.region)
    if (suggestion.view && suggestion.view in VIEW_NAMES) setView(suggestion.view as View)
    if (suggestion.side === 'L' || suggestion.side === 'R' || suggestion.side === 'B') setSide(suggestion.side)
  }

  function chooseRegion(next: string) {
    setRegion(next)
    const r = regions.find((x) => x.id === next)
    if (r?.laterality !== 'required') setSide('') // midline regions and "None of these" have no side
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!ready || saving) return
    setSaving(true)
    setError(null)
    try {
      const body = { region: region === NONE ? null : region, view: view as View, side: sided ? (side as Side) : null }
      onConfirmed(await confirmImage(job, image.index, body))
    } catch (err) {
      setError((err as Error).message)
      setSaving(false)
    }
  }

  const notes = image.warnings.filter((w) => w.code !== 'orientation_not_verified') // the plane shows that one (C2)
  const ids = { region: `${id}-region`, view: `${id}-view`, regionHint: `${id}-region-hint`, sideHint: `${id}-side-hint` }

  return (
    <section className="xray-confirm-form" data-testid="xray-confirm-form" aria-labelledby={`${id}-title`}>
      <h1 id={`${id}-title`}>{CONFIRM_COPY.title}</h1>
      <p className="xcf-intro">{CONFIRM_COPY.intro}</p>
      <div className="xcf-body">
        <figure className="xcf-thumb">
          <img src={join(base, image.file)} alt={CONFIRM_COPY.thumbAlt} data-testid="xray-thumbnail" />
        </figure>

        <form className="xcf-fields" onSubmit={(e) => void submit(e)} noValidate>
          {notes.length > 0 && (
            <div className="xcf-notes" role="note" aria-label={CONFIRM_COPY.notesLabel} data-testid="xray-confirm-notes">
              <ul>
                {notes.map((w) => (
                  <li key={w.code} data-code={w.code}>
                    {WARNING_COPY[w.code] ?? w.text}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="xcf-field">
            <label htmlFor={ids.region}>
              {CONFIRM_COPY.bodyArea}
              {region !== NONE && fromFile('region', region) && <FromFile testId="from-file-region" />}
            </label>
            <select
              id={ids.region}
              data-testid="confirm-region"
              value={region}
              required
              aria-required="true"
              aria-invalid={region === '' ? 'true' : undefined}
              aria-describedby={ids.regionHint}
              onChange={(e) => chooseRegion(e.target.value)}
            >
              <option value="" disabled>
                {CONFIRM_COPY.choose}
              </option>
              {regions.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.display}
                </option>
              ))}
              <option value={NONE}>{CONFIRM_COPY.noneOfThese}</option>
            </select>
            <div id={ids.regionHint}>
              {pre.out_of_mvp ? (
                <p className="xcf-msg" data-testid="xray-e2">
                  {XRAY_COPY.e2OutOfMvp}
                </p>
              ) : (
                pre.region === null &&
                region === '' && (
                  <p className="xcf-msg" data-testid="xray-e1">
                    {XRAY_COPY.e1UnknownRegion}
                  </p>
                )
              )}
              {suggestionParts.length > 0 && (
                <p className="xcf-suggestion" data-testid="xray-suggestion">
                  {fill(CONFIRM_COPY.suggestion, { parts: suggestionParts.join(', ') })}{' '}
                  <button type="button" className="link" onClick={applySuggestion}>
                    {CONFIRM_COPY.useSuggestion}
                  </button>
                </p>
              )}
            </div>
          </div>

          <div className="xcf-field">
            <label htmlFor={ids.view}>
              {CONFIRM_COPY.view}
              {view !== '' && fromFile('view', view) && <FromFile testId="from-file-view" />}
            </label>
            <select
              id={ids.view}
              data-testid="confirm-view"
              value={view}
              required
              aria-required="true"
              aria-invalid={view === '' ? 'true' : undefined}
              onChange={(e) => setView(e.target.value as View)}
            >
              <option value="" disabled>
                {CONFIRM_COPY.choose}
              </option>
              {VIEW_ORDER.map((v) => (
                <option key={v} value={v}>
                  {VIEW_NAMES[v]}
                </option>
              ))}
            </select>
          </div>

          {sided && (
            <fieldset className="xcf-field xcf-side" role="radiogroup" data-testid="confirm-side" aria-required="true" aria-describedby={ids.sideHint}>
              <legend>
                {CONFIRM_COPY.side}
                {side !== '' && fromFile('side', side) && <FromFile testId="from-file-side" />}
              </legend>
              <div className="xcf-radios">
                {SIDE_ORDER.map((s) => (
                  <label key={s}>
                    <input type="radio" name={`${id}-side`} value={s} checked={side === s} onChange={() => setSide(s)} />
                    {sideName(s)}
                  </label>
                ))}
              </div>
              <div id={ids.sideHint} aria-live="polite">
                {tagConflict && (
                  <p className="xcf-msg" data-testid="xray-e4-tags">
                    {fill(CONFIRM_COPY.tagsDisagree, { a: sideName(tagConflict.ImageLaterality), b: sideName(tagConflict.Laterality) })}
                  </p>
                )}
                {side === '' ? (
                  <p className="xcf-msg" data-testid="xray-e3">
                    {XRAY_COPY.e3SideMissing}
                  </p>
                ) : (
                  otherFileSide && (
                    <p className="xcf-msg xcf-conflict" data-testid="xray-e4">
                      {XRAY_COPY.e4SideConflict(sideName(otherFileSide), sideName(side))}
                    </p>
                  )
                )}
              </div>
            </fieldset>
          )}

          {error && (
            <p className="xcf-error" role="alert" data-testid="xray-confirm-error">
              {error}
            </p>
          )}
          <button type="submit" className="primary" data-testid="confirm-submit" disabled={!ready || saving}>
            {saving ? CONFIRM_COPY.saving : CONFIRM_COPY.confirm}
          </button>
        </form>
      </div>
    </section>
  )
}

function FromFile({ testId }: { testId: string }) {
  return (
    <span className="xcf-tag" data-testid={testId}>
      {CONFIRM_COPY.fromFile}
    </span>
  )
}
