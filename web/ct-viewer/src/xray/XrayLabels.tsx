import { WARNING_COPY, XRAY_COPY } from './copy'
import type { XrayImage, XrayReferenceManifest, XrayWarning } from './contract'
import './labels.css'

/**
 * ANN-67 X6 (OWNER: X6). Labels on the X-ray reference view, in every mode.
 *
 * LAYOUT (tech-lead, 6 Dec): only the D1 badge is overlaid on the 3D view (`XrayBadge`, top-left of the canvas).
 * The text (D2 sub-line, D6 adult note, notes for the warning codes and the elbow note) is `XrayLabelPanel`, in
 * normal flow below the view, so it never covers the highlighted bones, also at phone width.
 *
 * `adult_reference` is the D6 note itself, and `orientation_not_verified` is shown by X5 next to the Flip button
 * (C2), so neither is repeated in the notes list. D3 "Your X-ray (original image)." is the exported `PlaneCaption`;
 * X5 places it next to the plane / side panel.
 */
const SHOWN_ELSEWHERE = new Set(['adult_reference', 'orientation_not_verified'])

export function noteTexts(manifest: XrayReferenceManifest, image: XrayImage): string[] {
  const warnings: XrayWarning[] = [...(image.warnings ?? []), ...(manifest.warnings ?? [])]
  const out: string[] = []
  for (const w of warnings) {
    if (SHOWN_ELSEWHERE.has(w.code)) continue
    const text = WARNING_COPY[w.code] ?? w.text
    if (text && !out.includes(text)) out.push(text)
  }
  // F1: the elbow note follows the highlight too (a re-confirm to elbow before the manifest warnings catch up)
  if (image.highlight?.note_keys?.includes('elbow_partial') && !out.includes(XRAY_COPY.elbowNote)) out.push(XRAY_COPY.elbowNote)
  return out
}

/** D1: the ONLY label overlaid on the 3D view (top-left of the canvas). Solid dark chip, no close control. */
export function XrayBadge(props: { onOpenAbout: () => void }) {
  return (
    <button
      type="button"
      className="xray-badge"
      data-testid="xray-badge"
      aria-haspopup="dialog"
      title={XRAY_COPY.badgeHint}
      onClick={props.onOpenAbout}
    >
      {XRAY_COPY.badge}
    </button>
  )
}

/**
 * D2 sub-line, D6 adult note and the notes list, in NORMAL FLOW directly below the 3D view at every width (never
 * overlaid on it, so the highlighted bones are never covered). Always visible in all 3 modes.
 */
export function XrayLabelPanel(props: { manifest: XrayReferenceManifest; image: XrayImage }) {
  const notes = noteTexts(props.manifest, props.image)
  return (
    <div className="xray-labels xray-label-panel" data-testid="xray-labels">
      <h1 className="xray-sr-only" data-testid="xray-view-title">
        {XRAY_COPY.viewTitle}
      </h1>
      <p className="xray-subline" data-testid="xray-subline">
        {XRAY_COPY.subline}
      </p>
      <p className="xray-adult-note" data-testid="xray-adult-note">
        {XRAY_COPY.adultNote}
      </p>
      {notes.length > 0 && (
        <ul className="xray-notes" aria-label={XRAY_COPY.notesLabel} data-testid="xray-notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** D3 (exact). X5 renders this next to the X-ray plane (On body) and the image panel (Side by side). */
export function PlaneCaption() {
  return (
    <p className="xray-plane-caption" data-testid="xray-plane-caption">
      {XRAY_COPY.planeCaption}
    </p>
  )
}
