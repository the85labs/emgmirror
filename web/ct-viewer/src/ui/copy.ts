// All interface text in one place (copywriting pass, see docs/ct_platform/results/S3_viewer.md).
// Rules: plain words; research and education only; no diagnostic, treatment
// or surgical-planning claims; no claims about where data is processed.
import type { WindowState } from '../lib/windows'
import type { Approval } from '../review/review'
import type { MeshSourceKind } from '../lib/manifest'

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const fmt1 = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 })

const COPY_NOTICE = {
  pipeline:
    'Not for diagnosis, treatment or surgical planning. The 3D shapes are generated automatically from a CT scan and can contain errors. Measurements are approximate.',
  pipelineInvestigational:
    'The 3D shapes are generated automatically from a CT scan and can contain errors. Use them only with the CT images. Measurements are approximate.',
}

export const COPY = {
  product: 'CT 3D Viewer',
  ruoShort: 'Research use only',
  ruoLong: 'For research and education only. Not for diagnosis, treatment or surgical planning.',
  notice: COPY_NOTICE.pipeline,
  noticeInvestigational: COPY_NOTICE.pipelineInvestigational,
  /** Footer notice by where the 3D shapes come from (ANN-26): our processing, a reference dataset, or not stated. */
  noticeFor: (kind: MeshSourceKind) =>
    kind === 'pipeline'
      ? COPY_NOTICE.pipeline
      : kind === 'reference'
        ? 'Not for diagnosis, treatment or surgical planning. The 3D shapes come from a public reference dataset, not from automatic processing in this app, and can contain errors. Measurements are approximate.'
        : 'Not for diagnosis, treatment or surgical planning. The 3D shapes can contain errors. Measurements are approximate.',
  noticeInvestigationalFor: (kind: MeshSourceKind) =>
    kind === 'pipeline'
      ? COPY_NOTICE.pipelineInvestigational
      : kind === 'reference'
        ? 'The 3D shapes come from a public reference dataset, not from automatic processing in this app, and can contain errors. Use them only with the CT images. Measurements are approximate.'
        : 'The 3D shapes can contain errors. Use them only with the CT images. Measurements are approximate.',
  sourceLine: (dataset: string, subject: string) => `Sample data: ${dataset}${subject ? `, case ${subject}` : ''}.`,
  detailFailed: 'This is the light version of the model. The full detail did not load. Reload the page to try again.',
  loadedIn: (ms: number, tris: number) => `Model ready in ${(ms / 1000).toFixed(1)} s · ${Math.round(tris / 1000)}k triangles.`,
  versionTag: (shortSha: string) => `Version ${shortSha}`,
  versionTitle: (sha: string, built: string) => `Commit ${sha}${built && built !== 'unknown' ? `, built ${built}` : ''}`,
  skip: 'Skip to the viewer',
  viewsLabel: 'Views',
  tabModel: '3D model',
  canvasRole: 'interactive 3D view',
  canvasLabel:
    '3D model of the segmented structures. Drag to rotate, scroll to zoom. With the keyboard: arrow keys rotate, plus and minus zoom. Click a structure to show it on its own.',
  tabSlices: 'CT slices',
  structures: 'Structures',
  downloads: 'Downloads',
  toLight: 'Switch to light theme',
  toDark: 'Switch to dark theme',
  errorTitle: 'Something went wrong.',
  viewToolbar: '3D view controls',
  cameraLabel: 'View from',
  presetTitle: (p: string) => `View from ${p.toLowerCase()} (patient’s ${p.toLowerCase()} side)`,
  cutLabel: 'Cut',
  cutMode: { off: 'Off', plane: 'Plane', box: 'Box' } as Record<string, string>,
  cutSettings: 'Cut settings',
  orientation: 'Orientation',
  axial: 'Axial (top–bottom)',
  coronal: 'Coronal (front–back)',
  sagittal: 'Sagittal (left–right)',
  position: 'Position',
  tilt1: 'Tilt',
  tilt2: 'Turn',
  flip: 'Keep other side',
  boxAxis: {
    x: ['Right edge', 'Left edge'],
    y: ['Lower edge', 'Upper edge'],
    z: ['Back edge', 'Front edge'],
  } as Record<'x' | 'y' | 'z', [string, string]>,
  ctOnCut: 'CT on cut',
  off: 'Off',
  windowLabel: 'Contrast',
  windowCustom: (w: WindowState) => `Custom (${Math.round(w.centre)} / ${Math.round(w.width)})`,
  ctLoading: 'Loading CT for the cut face…',
  loadingModel: 'Loading 3D model…',
  loadingSlices: 'Loading CT slices…',
  modelLoaded: '3D model loaded.',
  isolated: (name: string) => (name ? `Showing ${name} on its own.` : ''),
  isolatedBar: (name: string) => `Showing ${name} on its own.`,
  showAll: 'Show all',
  isolate: 'Show on its own',
  close: 'Close',
  volume: (ml: number) => `${fmt1(ml)} mL`,
  area: (cm2: number) => `${fmt1(cm2)} cm² surface`,
  qcExplain: {
    Cut: 'This structure reaches the edge of the scan, so part of it is missing from the model.',
    Near: 'This structure is within 5 mm of the scan boundary. Review the source CT because nearby anatomy may be outside the field of view.',
    Surface: 'The surface is not fully closed. Repair it before 3D printing.',
    'Self-intersecting': 'The surface crosses itself in places. Repair it before 3D printing.',
    Shape: 'The smoothed surface differs from the scan outline by up to this distance in places.',
  } as Record<string, string>,
  cutNote: 'Part of this structure lies outside the scan, so the flat end is the scan edge, not anatomy.',
  downloadOne: (fmt: string, name: string) => `Download ${name} as ${fmt}`,
  sliceToolbar: 'Slice view controls',
  layoutLabel: 'Layout',
  sliceMode: {
    axial: 'Axial',
    coronal: 'Coronal',
    sagittal: 'Sagittal',
    multi: 'All three',
    oblique: 'Oblique',
    render: 'Volume',
  } as Record<string, string>,
  dragLabel: 'Drag to',
  drag: { windowing: 'Contrast', pan: 'Move', crosshair: 'Point' } as Record<string, string>,
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  reset: 'Reset',
  labelOverlay: 'Colour overlay',
  obliqueSettings: 'Oblique slice settings',
  startFrom: 'Start from',
  sliceHint: 'Drag to adjust contrast, scroll to move through slices, right-drag to move the image.',
  obliqueHint: 'Drag to adjust contrast. Use Tilt and Turn to angle the slice.',

  // linked position between the 3D views and the slices (ANN-28)
  linkLabel: 'Linked position',
  linkHint: 'Click the 3D model or the slices to set a point; it is shown in every view.',
  linkOff: (reason: string) => `Linked position is off: ${reason}`,
  linkLps: 'LPS mm',
  linkVoxel: 'Voxel (i, j, k)',
  linkVoxelOutside: 'outside the scan',
  linkVoxelUnknown: 'not known',
  linkVoxelGridSlices: 'grid of the volume shown on the slices',
  linkClear: 'Clear point',

  // 3D volume (direct rendering of the scan, available before the 3D model)
  tabVolume: '3D volume',
  volumeToolbar: '3D volume controls',
  volumeSource: 'Rendered directly from your scan',
  volumeSourceSample: 'Rendered directly from the scan',
  volumeSourceNote: 'Brightness shows tissue density only. Nothing has been identified or labelled in this view.',
  volumeShow: 'Show',
  volumeMetalNote: 'Metal / hardware shows only very dense material, such as metal implants. It stays empty when the scan has none.',
  volumeCanvasLabel:
    '3D rendering of the scan volume. Drag to rotate, scroll to zoom. Use the View from buttons for standard views.',
  volumeHint: 'Drag to rotate, scroll to zoom.',
  loadingVolume: 'Loading 3D volume…',
  cutDepth: 'Depth',
  cutAngle: 'Angle',
  cutTilt: 'Tilt',
  // 3D model still being built from the preview
  modelPending: '3D bone model processing…',
  modelPendingNote:
    'Finding the bones and building the model can take an hour or more. The 3D volume and the CT slices are ready now. This page updates by itself when the model is ready.',
  modelPendingStep: { preview_ready: 'Starting', segmenting: 'Finding bones, organs and vessels', 'building 3D': 'Building the 3D model' } as Record<string, string>,
  modelFailed: 'The 3D model could not be built.',
  modelFailedNote: 'The 3D volume and the CT slices of your scan are still available.',
  // failed jobs (ANN-29): the server's message is shown as is; only "input_refused" is about the scan
  jobFailedTitle: 'Processing stopped',
  jobRefusedTitle: 'This scan could not be used',
  jobSuggested: 'Suggested:',
  jobRetry: 'Retry',
  jobRetrying: 'Retrying…',
  jobUploadDifferent: 'Upload a different series',
  jobWaiting: 'Working on your scan…',
  jobWaitingNote: 'The 3D volume opens here as soon as the scan is read. This page updates by itself.',
  // partial runs: processing.partial_reasons from the manifest
  partialTitle: (skeletal: boolean) => (skeletal ? 'Some bones were not modelled:' : 'Some structures were not modelled:'),
  partialMore: (n: number) => `and ${n} more`,
  modelArrived: '3D bone model ready. Open the 3D model tab to see it.',
  // CPU draft (ANN-73): a coarse model shown while the full-quality one is built; no measurements on it
  draftLabel: 'Draft bones (3 mm, coarse): full-quality model still processing.',
  draftArrived: 'Draft bone model ready. Open the 3D model tab to see it.',
  modelReplacedDraft: 'Full-quality 3D bone model ready. It has replaced the draft.',
  modelPendingSidebar: 'Structures appear here when the 3D model is ready.',

  // volume-only results (MR and other non-CT scans): no segmentation, no 3D model, no HU
  noModel: 'No 3D model for this scan type',
  noModelNote: '3D models are built from CT scans only. This scan is shown as a 3D volume and as slices.',
  noModelSidebar: 'This scan type is shown as images only. Nothing has been identified or labelled.',
  tabSlicesScan: 'Slices',
  loadingSlicesScan: 'Loading slices…',
  slicesCanvasLabel: 'Scan slices. Drag to change brightness and contrast; scroll to move through slices.',
  slicesCanvasLabelCT: 'CT slices. Drag to change brightness and contrast; scroll to move through slices.',
  slicesLoadError: (ct: boolean, msg: string) => `Could not load the ${ct ? 'CT ' : ''}slices: ${msg}`,
  windowAuto: 'Scan default',
  volumeSourceNoteSignal: 'Brightness shows the scanner signal only, not tissue density. Nothing has been identified or labelled in this view.',
  scanWarnings: 'Notices about this scan',
  noticeVolumeOnly:
    'Not for diagnosis, treatment or surgical planning. The scan is shown as recorded; nothing has been identified or labelled.',
  processingVolumeOnly: 'No segmentation or 3D model was made for this scan type.',

  // labelling (build-time, see lib/build.ts)
  label: {
    research: 'Research use only. Not for clinical use.',
    investigational: 'Investigational device: for use only in an approved clinical investigation.',
  } as Record<string, string>,
  // study identifiers and version
  idLabel: 'Study and result identifiers',
  studyDate: 'Study date',
  series: 'Series',
  studyId: 'Study ID',
  version: 'Result version',
  notRecorded: 'not recorded',
  studyMissing: 'Study details missing. Check the patient and study before use.',
  notApproved: 'Not approved',
  notApprovedLong: 'Not approved: no clinician has approved this version of the models. Open the review.',
  approvedShort: (a: Approval) => `Approved · ${a.user} · ${when(a.time)}`,
  approvedLong: (a: Approval) => `Approved by ${a.user} (${a.role}) on ${when(a.time)} for version ${a.versionHash.slice(0, 12)}.`,
  approvalInvalid: (a: Approval) =>
    `The approval by ${a.user} on ${when(a.time)} was for version ${a.versionHash.slice(0, 12)}. The models have changed since, so it no longer applies.`,
  refNotApproved: 'NOT APPROVED. No clinician has approved this version of the models.',
  online: 'Online',
  offlineNow: 'Offline',
  savedAt: (iso: string) => `saved for offline use ${when(iso)}`,
  orientTitle: 'Patient orientation: L left, R right, A anterior, P posterior, S superior, I inferior',
  // reference mode
  referenceMode: 'Reference mode',
  exitReference: 'Leave reference mode',
  referenceIntro: 'Read-only view. Editing, approval and downloads are switched off.',
  saveOffline: 'Save for offline use',
  savingOffline: (d: number, t: number) => `Saving… ${d} of ${t}`,
  savedOffline: 'Saved for offline use',
  saveFailed: (msg: string) => `Could not save for offline use: ${msg}`,
  // DW-2 "Pin for OR": keep an upload on this device so it opens without a network
  pinButton: 'Keep offline',
  unpinButton: 'Remove offline copy',
  pinTitle: 'Keep this scan on this device so it opens without a network (for example in the operating room)',
  pinning: (d: number, t: number) => `Saving for offline… ${d} of ${t}`,
  pinned: 'This scan is kept on this device and opens without a network.',
  unpinned: 'The offline copy of this scan was removed from this device.',
  pinFailedPrefix: 'Could not keep offline',
  pinFailed: (msg: string) => `Could not keep offline: ${msg}`,
  // review
  review: 'Review',
  reviewTitle: 'Review and approval',
  reviewIntro:
    'The models are generated automatically and start as “Not approved”. Compare them with the CT slices, correct them, then approve this exact version. Any later change removes the approval.',
  stepReviewer: '1. Reviewer',
  yourName: 'Your name',
  yourRole: 'Your role',
  choose: 'Choose…',
  startReview: 'Start review',
  signedInAs: (n: string, r: string) => `Reviewing as ${n} (${r}).`,
  change: 'Change',
  identityNote: 'This build records the name you type. A clinical build will use your organisation’s sign-in.',
  stepCompare: '2. Compare with the CT',
  slicesSeen: 'You have opened the CT slices in this review.',
  slicesNotSeen: 'Open the “CT slices” tab and compare each structure with the images.',
  stepEdit: '3. Correct the models',
  eraseTool: 'Erase surface',
  eraseSize: 'Eraser size',
  eraseHint: 'Click a structure in the 3D view to erase the surface around that point.',
  excludeHint: 'To remove a whole structure, select it and choose “Exclude from model”.',
  noEdits: 'No corrections yet.',
  editExclude: (n: string) => `Excluded ${n}`,
  editErase: (n: string, r: number) => `Erased a ${r} mm area of ${n}`,
  removeEdit: (d: string) => `Undo: ${d}`,
  undo: 'Undo',
  stepApprove: '4. Approve',
  attest: 'I have compared every structure shown with the CT images and accept the corrections listed above.',
  approve: (v: string) => `Approve version ${v}`,
  revoke: 'Withdraw approval',
  needReviewer: 'Enter your name and role.',
  needSlices: 'Open the CT slices to compare.',
  needAttest: 'Confirm the comparison.',
  needVersion: 'Wait for the version check to finish.',
  stepRecord: '5. Record',
  exportRecord: 'Download review record (JSON)',
  auditLog: (n: number) => `History (${n})`,
  storageNote: 'The review record is kept in this browser only. Download it to keep a copy.',
  exclude: 'Exclude from model',
  include: 'Put back in model',
  excludedTag: 'Excluded',
  // structure list
  search: 'Find a structure',
  searchPlaceholder: 'e.g. liver, rib 4',
  showGroup: (g: string) => `Show all ${g.toLowerCase()}`,
  hideGroup: (g: string) => `Hide all ${g.toLowerCase()}`,
  show: 'Show',
  hide: 'Hide',
  opacity: 'Opacity',
  noMatch: 'No structures match.',
  count: (shown: number, total: number) => `${shown} of ${total} shown`,
  toggleItem: (name: string, visible: boolean) => `${visible ? 'Hide' : 'Show'} ${name}`,
  isolateItem: (name: string) => `Show ${name} on its own`,
  // downloads
  dlTitle: 'Download the model',
  dlIntro:
    'STL and 3MF files are for 3D printing (millimetres). GLB files open in most 3D viewers. Check every file before printing: automatic models can contain errors.',
  dlNotApproved: 'Not approved. These files are the automatic models, without any review corrections.',
  dlApproved: 'This version is approved. These files are the automatic models; review corrections are not yet applied to downloads.',
  dlWhole: 'Whole model',
  dlWeb: 'Web model (GLB, compressed)',
  dlPrint: 'Print model (GLB, all structures)',
  dlPer: 'Single structures',
  dlName: 'Structure',
  dlFiles: 'Files',
  // delete an upload (ANN-30)
  deleteButton: 'Delete upload',
  deleteTitle: 'Delete this upload?',
  /** names the upload: its file name when this browser remembers it, else its kind and upload time */
  deleteUploadName: (fileName: string | null, kind: string | null, createdIso: string | null) =>
    fileName
      ? `“${fileName}”${kind ? ` (${kind})` : ''}`
      : `Your ${kind ?? 'upload'}${createdIso ? ` uploaded ${when(createdIso)}` : ''}`,
  deleteBody: 'The original file, the images and any 3D model made from it are removed from the server. This cannot be undone.',
  deleteConfirm: 'Delete permanently',
  deleteCancel: 'Cancel',
  deleteBusy: 'Deleting…',
  deletedTitle: 'Upload deleted',
  deletedAt: (iso: string) => `Deleted on ${when(iso)}. It can no longer be opened from this or any other link.`,
  deletedNext: 'Upload another scan',
  kindLabel: (kind: string | null | undefined) =>
    !kind ? null : kind.toLowerCase() === 'xray' ? 'X-ray' : kind.toUpperCase() === 'MR' ? 'MRI scan' : kind.toUpperCase() === 'CT' ? 'CT scan' : null,
  // The retention statement (ANN-30 AC 12) is worded by the ANN-77 notice (upload/noticeCopy.ts) from GET /api/config.
}

/** X-ray on the reference skeleton (ANN-67). The E-state strings must match the server's messages word for word; the
 * badge (D1) and sub-line (D2) are the only strings allowed to say "your bones". Model attribution (and the word
 * "female") belongs in the About panel only. */
export const XRAY_COPY = {
  // A. confirm form
  confirmTitle: 'Check your X-ray',
  confirmIntro: 'Tell us which part of the body this X-ray shows. The 3D view opens after you press Confirm.',
  thumbAlt: 'Your X-ray (small preview)',
  bodyArea: 'Body area',
  view: 'View',
  side: 'Side',
  choose: 'Choose…',
  required: 'required',
  fromFile: 'from the file',
  suggestion: (what: string) => `The file description mentions: ${what}. This is only a hint, so please choose yourself.`,
  views: { AP: 'AP', PA: 'PA', LAT: 'Lateral', OBL: 'Oblique', OTHER: 'Other' } as Record<string, string>,
  sides: { L: 'Left', R: 'Right', B: 'Both' } as Record<string, string>,
  confirm: 'Confirm',
  confirming: 'Saving…',
  confirmLocked: 'The 3D view stays locked until you press Confirm.',
  confirmFailed: 'Your choice could not be saved. Please try again.',
  viewImageOnly: 'View the image',
  vocabLoading: 'Loading the list of body areas…',
  vocabFailed: 'The list of body areas could not be loaded. Please try again.',
  retry: 'Try again',
  // B. reference skeleton
  regionChange: 'Change body area or side',
  apply: 'Apply',
  loadingSkeleton: 'Loading the reference skeleton…',
  skeletonFailed: 'The reference skeleton could not be loaded. You can still view your X-ray side by side.',
  // C. image plane and toggles
  modes: { body: 'On body', side: 'Side by side', xray: 'X-ray only' } as Record<string, string>,
  modeLabel: 'Display',
  showSkeleton: 'Show skeleton',
  opacity: 'X-ray opacity',
  brightness: 'Brightness',
  contrast: 'Contrast',
  displayOnly: 'Brightness and contrast change the display only. Your image file is not changed.',
  resetDisplay: 'Reset',
  zoom: 'Zoom',
  orientationNotVerified: 'Orientation not verified',
  flip: 'Flip',
  photoOrientation: 'Orientation not checked. If left and right look swapped, tap Flip.',
  flipImage: 'Flip image',
  imageAlt: 'Your X-ray (original image)',
  // D. labels
  badge: 'Reference anatomy, not your bones.',
  subline:
    'This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show your bones, their shape, size or any injury.',
  planeLabel: 'Your X-ray (original image).',
  adultNote: "The reference skeleton is an adult. Children's bones look different on X-rays.",
  elbowNote: "The reference model's elbow joint is incomplete. The highlighted area is approximate.",
  about: 'About this view',
  aboutClose: 'Close',
  aboutTitle: 'About the reference skeleton',
  aboutModel: [
    'Reference skeleton: BoneHub, Visible Human Full-Skeleton 3D Bone Models (female subject, Visible Human), dataset DOI 10.57967/hf/10464, licensed CC BY 4.0.',
    'Source CT paper: DOI 10.1038/s41597-022-01905-2.',
    'Courtesy of the U.S. National Library of Medicine (NLM), Visible Human Project.',
    'The source surfaces were converted and decimated for the web. They were not repaired or fitted to anyone.',
  ],
  aboutSourceFile: 'Source record (SOURCE.txt):',
  chosenByYou: 'Region chosen by: you',
  chosenFromFile: 'Region chosen by: from the file, confirmed by you',
  historyTitle: 'Changes',
  uploadAnother: 'Upload another X-ray',
  // the X-ray result page while it opens, and when the X-ray could not be used (Demo 003)
  opening: 'Opening your X-ray…',
  failedTitle: "We couldn't use this X-ray",
  failedNote: 'Nothing was placed on the reference skeleton. You can upload another X-ray or a clearer photo of the film.',
  frameLabel: '2D X-ray',
  frameNote: 'For research and education only.',
  // the X-ray entry on the upload page (upload/xrayEntry.ts)
  entryButton: 'Upload X-ray',
  entryTitle: 'X-ray photo or image',
  entrySub: 'A photo of an X-ray film taken with your phone, or a PNG or JPEG of an X-ray. You choose the body area; it is shown on a reference skeleton.',
  entryHint: 'Have an X-ray or a photo of an X-ray film? Read the notice below, then tap Upload X-ray.',
  // E. failure and edge states (server messages; keep identical to the server copy)
  e1UnknownRegion: "We couldn't tell which part of the body this X-ray shows. Please choose it.",
  e2OutOfMvp: "We can't place this type of X-ray on the 3D body yet. You can still view the image.",
  e3SideMissing: 'Which side is this X-ray of?',
  e4SideConflict: (file: string, chosen: string) => `The file says ${file}, but you chose ${chosen}. Which is correct?`,
  e5Volume: 'This looks like a CT or MRI scan, not an X-ray.',
  e6Multiframe: 'This file has several frames; showing the first.',
  e7ForProcessing: 'This is a raw detector image and may look washed out.',
  e8Undecodable: "We couldn't read the image in this file.",
  e9PhonePhoto: 'Photos of X-ray films can be distorted.',
  e10BurnedIn: 'This image may have names or details printed on it.',
  e11MultiUpload: 'One X-ray at a time for now. Upload the next one after this.',
  heic: "iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it again.",
  noImage: "We couldn't find an X-ray image in this file.",
}

/** Server refusals of an X-ray upload (intake.py XRAY_* messages, word for word): the failed-job page shows them
 * without the CT "Upload a different series" wording. tests/xray_e2e.spec.ts checks them against the real server. */
export const XRAY_REFUSALS = new Set<string>([
  XRAY_COPY.e5Volume,
  XRAY_COPY.e8Undecodable,
  XRAY_COPY.e11MultiUpload,
  XRAY_COPY.heic,
  XRAY_COPY.noImage,
])

/** `xray.notices` codes (server contract) and the copy each shows as a general notice. `orientation_missing` and
 * `side_conflict` are shown where they apply (the lateral plane, the Side field). */
export const XRAY_NOTICE_COPY: Record<string, string> = {
  multiframe: XRAY_COPY.e6Multiframe,
  for_processing: XRAY_COPY.e7ForProcessing,
  burned_in: XRAY_COPY.e10BurnedIn,
  phone_photo: XRAY_COPY.e9PhonePhoto,
}
