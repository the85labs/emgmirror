import { WARNING_COPY, XRAY_COPY } from './copy'
import type { XrayImage, XrayReferenceManifest, XrayWarning } from './contract'
import './labels.css'

/**
 * ANN-67 X6 (OWNER: X6). Always-mounted labels on the X-ray reference view, in every mode:
 * - D1 badge "Reference anatomy, not your bones.": a solid dark chip at the top-left of the view, no animation, no
 *   close control; it is a button that opens About.
 * - D2 sub-line, D6 adult note (exact strings).
 * - Notes for the image's warning codes (E6, E7, E9, E10) and the elbow note (F1), with the viewer's own copy.
 *   `adult_reference` is the D6 note itself, and `orientation_not_verified` is shown by X5 next to the Flip button
 *   (C2), so neither is repeated here.
 * D3 "Your X-ray (original image)." is the exported `PlaneCaption`; X5 places it next to the plane / side panel.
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

export default function XrayLabels(props: { manifest: XrayReferenceManifest; image: XrayImage; onOpenAbout: () => void }) {
  const notes = noteTexts(props.manifest, props.image)
  return (
    <div className="xray-labels" data-testid="xray-labels">
      <h1 className="xray-sr-only" data-testid="xray-view-title">
        {XRAY_COPY.viewTitle}
      </h1>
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
      <div className="xray-label-panel">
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
