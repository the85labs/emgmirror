import type { XrayImage, XrayReferenceManifest } from './contract'

/**
 * ANN-67 X6 (OWNER: X6). About panel (D4): BoneHub, source-paper and NLM attribution with DOIs (must match
 * public/demo/whole-skeleton/SOURCE.txt), "converted and decimated", "female subject, Visible Human" (the ONLY
 * place "female" may appear), and "Region chosen by: you" / "from the file, confirmed by you" (+ B4 changes).
 * Scaffold stub.
 */
export default function AboutModel(props: { manifest: XrayReferenceManifest; image: XrayImage; open: boolean; onClose: () => void }) {
  if (!props.open) return null
  return (
    <aside className="xray-about" data-testid="xray-about" aria-label="About this model">
      <button type="button" onClick={props.onClose}>
        Close
      </button>
    </aside>
  )
}
