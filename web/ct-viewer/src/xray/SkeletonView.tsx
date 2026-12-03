import { useEffect } from 'react'
import { TEST_HOOKS, exposeTestHook } from '../lib/testHooks'
import type { XrayDebug, XrayImage, XrayReferenceManifest } from './contract'
import './skeleton.css'

export type XrayMode = 'on_body' | 'side_by_side' | 'xray_only'

/**
 * ANN-67 X5 (OWNER: X5). Reference skeleton + region highlight + X-ray plane (ACs B1–B5, C1–C7).
 * Scaffold stub. X5 loads `manifest.reference.glb`, renders `image.highlight`, and keeps `__xrayDebug`
 * current (the gated pattern below). Engine changes in src/model/* are additive only.
 */
export default function SkeletonView(props: { base: string; manifest: XrayReferenceManifest; image: XrayImage; mode: XrayMode }) {
  const { manifest, image, mode } = props
  useEffect(() => {
    // Test-only state. The `if (TEST_HOOKS)` wrapper is required: it removes this whole block from production builds.
    if (TEST_HOOKS) {
      const debug: XrayDebug = {
        mode,
        assetUrl: manifest.reference.glb,
        highlighted: (image.highlight?.bones ?? []).filter((b) => !b.dimmed).map((b) => b.id),
        dimmedOpacity: 0.25,
        planeMesh: false,
        planeAspect: null,
        imageAspect: image.dimensions.columns / image.dimensions.rows,
        badgeRect: null,
        highlightScreenRect: null,
      }
      exposeTestHook('__xrayDebug', debug)
    }
  }, [manifest, image, mode])
  return <section className="xray-skeleton" data-testid="xray-skeleton" aria-label="Reference skeleton" />
}
