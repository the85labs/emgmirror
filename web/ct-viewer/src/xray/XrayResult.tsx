import { useEffect, useState } from 'react'
import { join, type Manifest } from '../lib/manifest'
import { isXrayReference, type XrayImage, type XrayReferenceManifest } from './contract'
import ConfirmForm from './ConfirmForm'
import SkeletonView, { type XrayMode } from './SkeletonView'
import XrayLabels from './XrayLabels'
import AboutModel from './AboutModel'

/**
 * X-ray result page. OWNER after the ANN-67 scaffold: X5 (shell, mode toggle). It mounts X4's ConfirmForm and
 * X6's XrayLabels / AboutModel.
 *
 * - `kind: "xray_reference"` (v2, ANN-67): confirm form until `images[0].confirmed`, then the reference skeleton.
 *   One image per upload: only `images[0]` is rendered.
 * - `kind: "xray_2d"` (v1, ANN-65): legacy plain 2D image (jobs from before ANN-67, kept for 24 h).
 */
export default function XrayResult({ base, manifest }: { base: string; manifest: Manifest }) {
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
  }, [])
  if (isXrayReference(manifest)) return <XrayReference base={base} manifest={manifest} />
  return <LegacyXray base={base} manifest={manifest} />
}

function XrayReference({ base, manifest }: { base: string; manifest: XrayReferenceManifest }) {
  const job = new URLSearchParams(location.search).get('job') ?? ''
  const [image, setImage] = useState<XrayImage>(manifest.images[0])
  const [mode] = useState<XrayMode>('on_body')
  const [aboutOpen, setAboutOpen] = useState(false)
  const locked = image.confirmed === null // AC A5: no 3D view before Confirm
  return (
    <div className="xray-result xray-reference" data-testid="xray-reference" data-locked={locked ? 'true' : 'false'}>
      <main id="main">
        {locked ? (
          <ConfirmForm job={job} manifest={manifest} image={image} onConfirmed={setImage} />
        ) : (
          <>
            <SkeletonView base={base} manifest={manifest} image={image} mode={mode} />
            <XrayLabels manifest={manifest} image={image} onOpenAbout={() => setAboutOpen(true)} />
            <AboutModel manifest={manifest} image={image} open={aboutOpen} onClose={() => setAboutOpen(false)} />
          </>
        )}
      </main>
    </div>
  )
}

/** ANN-65 `xray_2d` view, unchanged. */
function LegacyXray({ base, manifest }: { base: string; manifest: Manifest }) {
  const image = typeof manifest.image === 'string' ? manifest.image : 'xray.png'
  const dims = manifest.dimensions
  const warnings = manifest.warnings ?? []
  return (
    <div className="xray-result" data-testid="xray-result">
      <header>
        <span className="xray-label">2D X-ray</span>
        <span className="xray-ruo">Research use only. Not for diagnosis or surgical planning.</span>
      </header>
      <main id="main">
        {warnings.length > 0 && (
          <ul className="xray-warnings" role="note" aria-label="Notes about this image" data-testid="scan-warnings">
            {warnings.map((w, i) => (
              <li key={`${i}-${w}`}>{w}</li>
            ))}
          </ul>
        )}
        <figure>
          <img src={join(base, image)} alt="Your X-ray (display copy)" width={dims?.columns} height={dims?.rows} />
          <figcaption>
            Your X-ray{manifest.modality ? ` (${manifest.modality})` : ''}, shown as a 2D image. No 3D model is built from an X-ray.
          </figcaption>
        </figure>
        {manifest.reference_anatomy?.note && <p className="xray-note">{manifest.reference_anatomy.note}</p>}
        <p className="xray-note">
          <a href="/">Upload another scan</a>
        </p>
      </main>
    </div>
  )
}
