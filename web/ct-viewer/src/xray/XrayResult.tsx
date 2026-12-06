import { useEffect } from 'react'
import { join, type Manifest } from '../lib/manifest'
import DeleteJob from '../ui/DeleteJob'

/** Minimal result view for a single X-ray (`kind: "xray_2d"`, ANN-65): the display image with a "2D X-ray" label.
 * The reference-skeleton view is a later story (ANN-67). */
export default function XrayResult({ base, manifest, job, onDeleted }: { base: string; manifest: Manifest; job?: string | null; onDeleted?: (at: string) => void }) {
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
  }, [])
  const image = typeof manifest.image === 'string' ? manifest.image : 'xray.png'
  const dims = manifest.dimensions
  const warnings = manifest.warnings ?? []
  return (
    <div className="xray-result" data-testid="xray-result">
      <header>
        <span className="xray-label">2D X-ray</span>
        <span className="xray-ruo">Research use only. Not for diagnosis or surgical planning.</span>
        {job && onDeleted && <DeleteJob job={job} onDeleted={onDeleted} />}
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
