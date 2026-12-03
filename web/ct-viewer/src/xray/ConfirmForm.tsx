import type { XrayImage, XrayReferenceManifest } from './contract'
import './confirm.css'

/**
 * ANN-67 X4 (OWNER: X4). Per-image Body area / View / Side form (ACs A1–A6, E1–E4, E9, E10).
 * Scaffold stub: renders a placeholder so the shell's lock (A5) is testable. X4 replaces the body.
 * Rules: options come from `manifest.regions` only; no default side; Confirm is always required.
 */
export default function ConfirmForm(props: {
  job: string
  manifest: XrayReferenceManifest
  image: XrayImage
  onConfirmed: (image: XrayImage) => void
}) {
  void props
  return (
    <section className="xray-confirm-form" data-testid="xray-confirm-form" aria-label="Confirm this X-ray">
      <p>Confirm the body area, view and side of this X-ray.</p>
    </section>
  )
}
