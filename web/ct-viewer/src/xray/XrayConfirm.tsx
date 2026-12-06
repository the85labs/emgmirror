import { useId, useMemo, useState } from 'react'
import { XRAY_COPY as C } from '../ui/copy'
import type { Resolved, XrayInfo } from './api'
import { SIDES, viewFromResolved, VIEW_CODES, type Side, type ViewCode, type Vocabulary } from './vocab'

export interface FormValue {
  region: string
  view: ViewCode | ''
  side: Side | ''
}

interface Props {
  vocab: Vocabulary
  imageUrl: string
  xray: XrayInfo
  notices: string[]
  busy: boolean
  error: string | null
  onConfirm: (v: { region: string | null; view: ViewCode; side: Side | null }) => void
}

const sideOf = (raw: unknown): Side | null => {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
  return s === 'L' || s === 'LEFT' ? 'L' : s === 'R' || s === 'RIGHT' ? 'R' : s === 'B' || s === 'BOTH' ? 'B' : null
}

/** The values the file gave, used to pre-fill the form. Free-text hints (`suggested`) never fill a field (A3). */
export function prefill(vocab: Vocabulary, r: Resolved | undefined, isPhoto: boolean): FormValue {
  if (!r || isPhoto) return { region: '', view: '', side: '' }
  const region = r.source?.region && r.region && vocab.byId[r.region] ? r.region : ''
  const view = r.source?.view ? viewFromResolved(r.view) : ''
  // no default side (A4): only a side read from a laterality tag, and only for a paired region
  const side = r.source?.side && r.side && vocab.needsSide(region) ? r.side : ''
  return { region, view, side }
}

/** A1-A6: thumbnail, Body area / View / Side, "from the file" tags, then Confirm. The 3D view stays locked until then. */
export default function XrayConfirm({ vocab, imageUrl, xray, notices, busy, error, onConfirm }: Props) {
  const r = xray.resolved
  const isPhoto = !!xray.is_photo
  const initial = useMemo(() => prefill(vocab, r, isPhoto), [vocab, r, isPhoto])
  const [v, setV] = useState<FormValue>(initial)
  const id = useId()

  // the two laterality tags disagree (E4): show both values, select neither
  const tagSides = [sideOf(xray.ImageLaterality), sideOf(xray.Laterality)].filter((s): s is Side => !!s)
  const conflict = notices.includes('side_conflict') || (tagSides.length === 2 && tagSides[0] !== tagSides[1]) || !!r?.reasons?.some((x) => /disagree/i.test(x))
  const fileSides = new Set<Side>(conflict ? tagSides : initial.side ? [initial.side] : [])
  const outOfMvp = !!r?.out_of_mvp
  const sided = vocab.needsSide(v.region)
  const fromFile = {
    region: !!initial.region && v.region === initial.region,
    view: !!initial.view && v.view === initial.view,
  }
  // the file's side differs from the user's choice: say both (E4)
  const fileSide = conflict ? tagSides.find((s) => s !== v.side) : initial.side || null
  const overrides = sided && !!v.side && !!fileSide && fileSide !== v.side && (conflict || !!initial.side)
  const sug = r?.suggested
  const sugText = [sug?.region && vocab.display(sug.region), sug?.view && C.views[sug.view], sug?.side && C.sides[sug.side]]
    .filter(Boolean)
    .join(', ')
  const valid = !!v.region && !!v.view && (!sided || !!v.side)

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!valid || busy) return
    onConfirm({ region: v.region, view: v.view as ViewCode, side: sided ? (v.side as Side) : null })
  }
  const tag = <span className="xc-tag">{C.fromFile}</span>

  return (
    <form className="xc" data-testid="xray-confirm-form" onSubmit={submit} aria-labelledby={`${id}-t`} noValidate>
      <h1 id={`${id}-t`}>{C.confirmTitle}</h1>
      <p className="xc-intro">{C.confirmIntro}</p>
      <div className="xc-body">
        <img className="xc-thumb" src={imageUrl} alt={C.thumbAlt} data-testid="xray-thumb" />
        <div className="xc-fields">
          {outOfMvp && !v.region && (
            <p className="xc-note" role="status" data-testid="xray-e2">
              {C.e2OutOfMvp}
            </p>
          )}
          <div className="xc-field">
            <label htmlFor={`${id}-region`}>
              {C.bodyArea} <span className="xc-req">({C.required})</span> {fromFile.region && tag}
            </label>
            <select
              id={`${id}-region`}
              value={v.region}
              required
              aria-required="true"
              aria-describedby={!v.region && !outOfMvp ? `${id}-e1` : undefined}
              onChange={(e) => setV({ ...v, region: e.target.value, side: vocab.needsSide(e.target.value) ? v.side : '' })}
              data-testid="xray-region"
            >
              <option value="">{C.choose}</option>
              {vocab.regions.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
            {!v.region && !outOfMvp && (
              <p className="xc-help" id={`${id}-e1`} data-testid="xray-e1">
                {C.e1UnknownRegion}
              </p>
            )}
          </div>
          <div className="xc-field">
            <label htmlFor={`${id}-view`}>
              {C.view} <span className="xc-req">({C.required})</span> {fromFile.view && tag}
            </label>
            <select id={`${id}-view`} value={v.view} required aria-required="true" onChange={(e) => setV({ ...v, view: e.target.value as ViewCode })} data-testid="xray-view">
              <option value="">{C.choose}</option>
              {VIEW_CODES.map((c) => (
                <option key={c} value={c}>
                  {C.views[c]}
                </option>
              ))}
            </select>
          </div>
          {sided && (
            <fieldset className="xc-field xc-side" data-testid="xray-side" role="radiogroup" aria-labelledby={`${id}-side-l`} aria-required="true" aria-describedby={!v.side ? `${id}-e3` : undefined}>
              <legend id={`${id}-side-l`}>
                {C.side} <span className="xc-req">({C.required})</span>
              </legend>
              <div className="xc-radios">
                {SIDES.map((s) => (
                  <label key={s} className={v.side === s ? 'on' : ''}>
                    <input type="radio" name={`${id}-side`} value={s} checked={v.side === s} required onChange={() => setV({ ...v, side: s })} />
                    {C.sides[s]} {fileSides.has(s) && tag}
                  </label>
                ))}
              </div>
              {!v.side && (
                <p className="xc-help" id={`${id}-e3`} data-testid="xray-e3">
                  {C.e3SideMissing}
                </p>
              )}
              {overrides && (
                <p className="xc-note" role="status" data-testid="xray-e4">
                  {C.e4SideConflict(C.sides[fileSide!], C.sides[v.side])}
                </p>
              )}
            </fieldset>
          )}
          {sugText && (
            <p className="xc-suggest" data-testid="xray-suggestion">
              {C.suggestion(sugText)}
            </p>
          )}
          <div className="xc-actions">
            <button type="submit" className="primary" disabled={!valid || busy} data-testid="xray-confirm">
              {busy ? C.confirming : C.confirm}
            </button>
            {outOfMvp && !v.region && (
              <button type="button" onClick={() => onConfirm({ region: null, view: (v.view || 'OTHER') as ViewCode, side: null })} data-testid="xray-view-only">
                {C.viewImageOnly}
              </button>
            )}
          </div>
          <p className="xc-locked">{C.confirmLocked}</p>
          {error && (
            <p role="alert" className="xc-error">
              {error}
            </p>
          )}
        </div>
      </div>
    </form>
  )
}
