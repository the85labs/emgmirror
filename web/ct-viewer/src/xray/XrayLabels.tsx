import { XRAY_COPY } from './copy'
import type { XrayImage, XrayReferenceManifest } from './contract'
import './labels.css'

/**
 * ANN-67 X6 (OWNER: X6). Always-mounted labels: badge (D1, no close, opens About), sub-line (D2), adult note (D6),
 * warning-code notes, elbow note (F1). Scaffold: minimal markup with the exact strings; X6 styles and completes it.
 */
export default function XrayLabels(props: { manifest: XrayReferenceManifest; image: XrayImage; onOpenAbout: () => void }) {
  return (
    <div className="xray-labels" data-testid="xray-labels">
      <button type="button" className="xray-badge" data-testid="xray-badge" onClick={props.onOpenAbout}>
        {XRAY_COPY.badge}
      </button>
      <p className="xray-subline">{XRAY_COPY.subline}</p>
      <p className="xray-adult-note" data-testid="xray-adult-note">{XRAY_COPY.adultNote}</p>
    </div>
  )
}
