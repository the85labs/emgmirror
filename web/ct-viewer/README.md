# CT 3D Viewer (web)

Web viewer for CT-to-3D results: a PBR 3D model view (three.js / React-Three-Fiber) and CT slices (NiiVue 1.0).
**Research and education use only; not for diagnosis, treatment or surgical planning.**

Milestone S3 of [docs/ct_platform/PLAN.md](../../docs/ct_platform/PLAN.md). Results, screenshots and test output:
[docs/ct_platform/results/S3_viewer.md](../../docs/ct_platform/results/S3_viewer.md).

## Run

```bash
npm install
npm run sample      # downloads one public TotalSegmentator case (~48 MB compressed) and builds public/sample/
npm run dev         # http://localhost:5173/
```

`npm run sample` builds the TotalSegmentator v2.0.1 small-subset subject `s0011` from the Zenodo
reference masks. It is a thorax, abdomen and pelvis scan, not a head-to-toe study. The 117 structures
are dataset reference labels, not emgmirror model predictions. The sample is kept in ignored local
data folders and is not committed. The command needs Python 3 with `numpy scipy nibabel scikit-image
trimesh fast_simplification lxml`, Node dependencies from `npm install`, and network access to
`zenodo.org` if the subject has not already been downloaded.

Open another result folder with `?result=<url-or-path>/` (it must contain `manifest.json`).
Add `&mode=reference` for the read-only reference mode.

The upload app defaults to the research `skeletal` segmentation profile: full-resolution TotalSegmentator plus
the MOOSE peripheral-bone task, scheduled even when baseline limb markers are absent. It is CPU-intensive and
does not guarantee complete anatomy. Set `CTAPP_SEGMENTATION_PROFILE=standard` to use marker-planned optional
limb processing. The skeletal profile rejects `CTAPP_FAST=1` and `CTAPP_ENABLE_MOOSE=0` at startup instead of
silently skipping its required model path. Each result records the profile and model coverage states.

## Labelling (build-time)

```bash
npm run build                                         # "Research use only. Not for clinical use." (default)
VITE_LABEL_STATUS=investigational npm run build       # "Investigational device: for use only in an approved clinical investigation."
```

The label cannot be changed from the URL. Use-related hazards and the reviewer workflow are described in
[docs/ct_platform/device/S3_use_specification.md](../../docs/ct_platform/device/S3_use_specification.md).

## Build and test

```bash
npm run build       # type check + production build into dist/ (not committed)
npm test            # Playwright smoke and accessibility tests against `vite preview`
npm run screenshots # writes docs/ct_platform/results/img/S3_*.jpg
```

## Latency engine (DW-2, ANN-83)

Budget: a processed case opens in ≤ 1 s cached and ≤ 3 s cold on 4G (first 3D frame); view switch ≤ 200 ms; a
pinned case opens offline. Measurements and method: [docs/ct_platform/results/latency_2026-12-11.md](../../docs/ct_platform/results/latency_2026-12-11.md).

- **Timings**: `window.__ctvTimings` (`src/lib/timings.ts`) holds `manifestLoaded`, `firstVolumeFrame`, `fullVolumeFrame`,
  `firstMeshFrame`, `slicesReady` (ms since navigation) and `viewSwitches`; each is also a `performance.mark` `ctv:<name>`.
- **Harness**: `node tools/latency_harness.mjs --url <server> --job <id>` (cold/warm × none/Fast 4G/Slow 4G) against a case
  made by `python scripts/make_latency_fixture.py` (the server's own preview and meshing code; reference masks or a phantom).
- **Progressive volume**: the server publishes `ct_small.nii.gz` (≤ 128 voxels per axis, ≤ 1 M voxels) with the preview;
  the 3D volume renders it first and swaps in `ct_render` when that arrives.
- **Caching**: JSON documents carry `file_versions` (content hashes); the viewer requests files as `<name>?v=<hash>`, which
  the server answers `Cache-Control: private, max-age=31536000, immutable` (`src/lib/fetchCache.ts`,
  `src/emgmirror/ctapp/http_cache.py`). Documents are revalidated; API answers stay `no-store`.
- **Prefetch**: after the home screen or a case is shown, the manifest and small volume of the 3 most recent cases are
  fetched at low priority (`src/lib/prefetch.ts`; `GET /api/cases` when `/api/config` has `case_library: true`).
- **Pin for OR**: `src/lib/pin.ts` (`pinCase`, `unpinCase`, `isPinned`, `listPinned`; stable API, documented in the file)
  and the service worker `public/sw.js`. Caches are per signed-in user; deleting a case removes its pin.
- **Tests**: `tests/latency.spec.ts` (budget with `LATENCY_SLACK`, default 3 for software WebGL; offline; delete; user change;
  prefetch).

## Input: the result folder

`manifest.json` version 1 from the S2 mesher (`src/emgmirror/ctmesh/`), plus `ct.nii.gz` and `labels.nii.gz`.
The viewer also reads these optional keys, proposed for S2:

| key | use | fallback |
|---|---|---|
| `structures[].label` | value of this structure in `labels.nii.gz` | position in the list + 1 |
| `structures[].display.system` | `skeleton`, `organs`, `vessels`, `muscles`, `other` | guessed from the id |
| `structures[].display.material` | `bone`, `artery`, `vein`, `organ`, `muscle` | guessed from the id |
| `volumes.ct_preview` | a ≤256-voxel copy of the CT for the slice inside the 3D view | `ct.nii.gz`, downsampled in a worker |
| `study.{study_date, series_description, study_hash}` | de-identified identifiers shown on every screen | a red "Study details missing" message |
| `volumes.ct_render` | display-only, block-averaged copy (≤16M voxels in total, near-isotropic, ≤512 per axis) for the 3D volume tab | `ct_preview`, then `ct` |
| `modality` | HU presets in the 3D volume tab apply only to `CT` | `CT` |

### Preview before the 3D model (upload app)

Right after intake the upload app writes `preview.json` (`{"version": 1, "stage": "preview", "modality": "CT",
"volumes": {"ct": "ct.nii.gz", "ct_render": "ct_render.nii.gz"}, "grid", "render_volume", "intake", "study"}`)
and `GET /api/jobs/{job}` reports `preview: {ready, file, url, seconds}` and the step `preview_ready`. The upload
page then opens `?result=/results/{job}/&job={job}`. With `job` set, the viewer reads `manifest.json` only once the
job is `done`; before that it opens `preview.json` on the 3D volume tab ("Rendered directly from your scan", bone
and soft-tissue HU presets, cut plane) and the CT slices, shows "3D bone model processing…" in the 3D model tab,
polls the job every 5 s and adds the model and colour overlay in place when the job is done. If the job fails, the
volume and slices stay available and the 3D model tab shows the error.

### X-ray: covering printed names before upload (ANN-78)

After a single X-ray (DICOM, PNG or JPEG) is chosen, the upload page shows "Cover any names or details printed on
your X-ray." The user draws black boxes over the image (mouse or touch drag; or "Add a box", then arrow keys to
move, Shift + arrow keys to resize, Delete to remove). The covering happens in the browser and only the covered
image is uploaded (`src/upload/RedactStep.tsx`, pure functions in `src/lib/redact.ts`). Nothing is detected
automatically; there is no OCR.

- Upload stays disabled until the user draws a box or presses "Nothing to hide", unless a DICOM file has
  Burned In Annotation (0028,0301) = NO. PNG and JPEG always count as unknown.
- PNG / JPEG: re-encoded from the canvas as `xray.png` (EXIF and other metadata are dropped; 16-bit PNG becomes
  8-bit).
- DICOM (`dicom-parser` 1.8.21 locates Pixel Data): Explicit and Implicit VR Little Endian, 8 or 16 bits allocated,
  MONOCHROME1 / MONOCHROME2 / RGB (interleaved or planar), all frames. Boxed samples are set to the value that
  displays as black (0; the highest value for MONOCHROME1; the lowest for signed MONOCHROME2). The Icon Image
  Sequence thumbnail and overlay planes (60xx,3000) are zeroed. No other byte changes; Burned In Annotation is
  left as it was (a box is not proof that nothing else is printed). Sent as `xray.dcm`.
- Compressed DICOM (any encapsulated transfer syntax) is refused: "This DICOM file is compressed; please export it
  as PNG or uncompressed DICOM." Big Endian, Deflate, other photometric interpretations (YBR, palette) and other
  bit depths are refused with a similar message.

### Volume-only results (MR)

A final manifest with `kind: "volume_only"` (or no `combined` key) has no 3D model. The viewer opens it on the
3D volume tab when `classification` is `volumetric` (a bare value or the classifier record's `classification`),
otherwise on the slices tab; the 3D model tab shows "No 3D model for this scan type" and polling stops once
the job is done. For non-CT `modality` the Bone / Soft tissue presets and HU window presets are hidden, contrast
starts from `display_window_hints` (`centre`/`width`, else `low`/`high`, else the data range) and no HU wording
is shown. Manifest `warnings` are shown as a notice above the 3D volume and the slices. On the upload page,
NIfTI / NRRD / MetaImage uploads send the CT / MRI choice as `modality=` on `POST /api/jobs`; DICOM and ZIP
uploads send none (the server reads the Modality tag).

Mesh nodes in `combined_web.glb` are matched to structures by node or mesh name (= `id`).

### Linked position (3D model, CT slices, 3D volume)

A click on a mesh surface in the 3D model, or a crosshair move on the slices (click in Point mode, scroll, keys),
sets one shared position. It is kept in patient **LPS mm** and shown in a small readout (LPS mm to 1 decimal, and
the voxel index `i, j, k` in the CT grid). Conversions, all in `src/lib/coords.ts`:

- glTF m → LPS mm: the exact inverse of `manifest.lps_to_gltf` applied to the three.js hit point (no pixel guessing).
- LPS mm ↔ NiiVue world (NIfTI **RAS** mm): `RAS = (-x, -y, z)`. Only the x and y signs flip; origin and scale
  are shared. NiiVue's `setCrosshairPos` / `getCrosshairPos` and the `locationChange` event are in RAS mm.
- LPS mm → voxel: `ijk = diag(1/spacing) · D⁻¹ · (p − origin)` with the SimpleITK grid recorded by intake
  (`intake.canonical_*`, or `preview.json` `grid`). Results without a recorded grid (the public demo) use the
  NIfTI header of the volume shown on the slices, marked with `*` in the readout.

The model shows a sphere marker at the point; the 3D volume shows NiiVue's 3D crosshair (`is3DCrosshairVisible`).
The link is switched off, with a plain note, when the result has a 3D model but no valid `lps_to_gltf`, when intake
records no or non-orthonormal direction cosines, or when the grid is oblique (a direction column whose largest
component is below 0.98, the rule `emgmirror.ct.dicom` uses; NiiVue draws such grids in voxel order) or carries an
explicit `oblique: true` flag.

## Layout

| path | what |
|---|---|
| `src/model/engine.ts` | render pipeline: opaque pass, stencil-capped cuts, GTAO, CT slice on the cut, depth-peeled translucency, tone mapping, GPU picking |
| `src/model/ModelView.tsx` | R3F canvas, camera presets, orbit, hover / click, keyboard |
| `src/model/clip.ts` | cut plane / box geometry in patient terms |
| `src/slices/SliceView.tsx` | NiiVue: axial / coronal / sagittal / all three, volume rendering, window/level, label overlay |
| `src/volume/VolumeView.tsx` | NiiVue 3D volume render of the scan itself (3D volume tab): HU presets, cut plane, camera presets |
| `src/lib/coords.ts`, `src/link/` | linked position: LPS / glTF / RAS / voxel maths, shared state, readout |
| `src/slices/ObliqueView.tsx` | oblique slice (NiiVue 1.0 has no oblique 2D view) |
| `src/lib/niftiWorker.ts` | NIfTI fetch + gunzip + half-float conversion in a worker |
| `src/ui/copy.ts` | all interface text |
| `src/review/` | review, edit and approval records bound to the result version hash |
| `src/ui/StatusBar.tsx` | label banner, study identifiers, version, approval status, offline state |
| `public/sw.js`, `src/lib/offline.ts` | offline cache for reference mode |
| `tools/` | sample download (HTTP range reads of the Zenodo zip), sample builder, old-viewer comparison |

## Licences

three.js, React, React-Three-Fiber, drei, meshoptimizer, fflate: MIT. NiiVue: BSD-2-Clause.
Sample data: TotalSegmentator dataset small v2.0.1 (Wasserthal et al.), CC BY 4.0,
doi:10.5281/zenodo.10047263. The sample renders reference masks and must not be described as
segmentation performed by the emgmirror backend.
