import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { join, type Manifest } from '../lib/manifest'
import { isXrayReference, type XrayImage, type XrayReferenceManifest } from './contract'
import ConfirmForm from './ConfirmForm'
import type { XrayMode } from './SkeletonView'
// three.js stays out of the entry bundle: the skeleton view is its own chunk
const SkeletonView = lazy(() => import('./SkeletonView'))
import { XrayBadge, XrayLabelPanel } from './XrayLabels'
import { XRAY_COPY } from './copy'
import './skeleton.css' // also loaded with the lazy chunk; here so the hidden h1 is styled from the first paint
import SkeletonChange from './SkeletonChange'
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

const MODES: { id: XrayMode; label: string }[] = [
  { id: 'on_body', label: 'On body' },
  { id: 'side_by_side', label: 'Side by side' },
  { id: 'xray_only', label: 'X-ray only' },
]

function XrayReference({ base, manifest }: { base: string; manifest: XrayReferenceManifest }) {
  const job = new URLSearchParams(location.search).get('job') ?? ''
  // MVP: one image per upload, so only images[0] is ever shown (no picker)
  const [image, setImage] = useState<XrayImage>(manifest.images[0])
  const placement = image.highlight?.placement ?? 'side_by_side'
  const [mode, setMode] = useState<XrayMode>(placement === 'on_body' ? 'on_body' : 'side_by_side')
  const [aboutOpen, setAboutOpen] = useState(false)
  const locked = image.confirmed === null // AC A5: no 3D view before Confirm
  // C7 mark: the moment the view unlocks (Confirm tapped, or the page opened on a confirmed X-ray)
  const unlockedAt = useRef(performance.now())
  const wasLocked = useRef(locked)
  if (wasLocked.current && !locked) unlockedAt.current = performance.now()
  wasLocked.current = locked

  // C3 / E2: Oblique, Other and "not on the body" have no plane on the body
  useEffect(() => {
    if (placement !== 'on_body' && mode === 'on_body') setMode('side_by_side')
  }, [placement, mode])

  return (
    <div className="xray-result xray-reference" data-testid="xray-reference" data-locked={locked ? 'true' : 'false'}>
      <main id="main">
        {locked ? (
          <ConfirmForm job={job} manifest={manifest} image={image} onConfirmed={setImage} />
        ) : (
          <>
            {/* a11y: the page needs one h1 (axe page-has-heading-one); visually hidden, the existing view name */}
            <h1 className="xray-sr-only">{XRAY_COPY.referenceLabel}</h1>
            {/* Only the badge is overlaid on the 3D view (D1: top-left, every mode); it has its own slot, so it never
                remounts when the 3D chunk finishes loading. */}
            <div className="xray-stage-wrap">
              <Suspense fallback={null}>
                <SkeletonView base={base} manifest={manifest} image={image} mode={mode} t0={unlockedAt.current} />
              </Suspense>
              <div className="xray-labels-slot">
                <XrayBadge onOpenAbout={() => setAboutOpen(true)} />
              </div>
            </div>
            {/* The text labels (D2, D6, notes) are in normal flow below the view, never over the highlighted bones. */}
            <XrayLabelPanel manifest={manifest} image={image} />
            <div className="xray-shell-bar">
              <div className="xray-modes" role="radiogroup" aria-label="Display">
                {MODES.map((m) => {
                  const off = m.id === 'on_body' && placement !== 'on_body'
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="radio"
                      className="xray-btn"
                      aria-checked={mode === m.id}
                      disabled={off}
                      title={off ? 'This X-ray is shown next to the skeleton, not on it.' : undefined}
                      data-testid={`xray-mode-${m.id}`}
                      onClick={() => setMode(m.id)}
                    >
                      {m.label}
                    </button>
                  )
                })}
              </div>
              <SkeletonChange job={job} manifest={manifest} image={image} onChange={setImage} />
            </div>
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
