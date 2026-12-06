/**
 * X-ray mode copy (ANN-67). OWNER: X6. Everyone else imports keys; to change a string, ask X6.
 * Strings marked "exact" are quoted verbatim from the ANN-67 ACs; tests assert them character for character.
 * D5 copy lint (tests/copy_lint.spec.ts, X6) scans every string exported here.
 */
export const XRAY_COPY = {
  // D1 (exact; D5 allow-list)
  badge: 'Reference anatomy, not your bones.',
  // D2 (exact; D5 allow-list)
  subline:
    'This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show your bones, their shape, size or any injury.',
  // D3 (exact)
  planeCaption: 'Your X-ray (original image).',
  // D6 (exact)
  adultNote: "The reference skeleton is an adult. Children's bones look different on X-rays.",
  // F1 (exact)
  elbowNote: "The reference model's elbow joint is incomplete. The highlighted area is approximate.",
  // C2
  orientationNotVerified: 'Orientation not verified',
  referenceLabel: 'Reference skeleton',

  // E-states (exact)
  e1UnknownRegion: "We couldn't tell which part of the body this X-ray shows. Please choose it.",
  e2OutOfMvp: "We can't place this type of X-ray on the 3D body yet. You can still view the image.",
  e3SideMissing: 'Which side is this X-ray of?',
  /** E4: fill with sideName(fileSide) / sideName(userSide). */
  e4SideConflict: (fileSide: string, userSide: string) => `The file says ${fileSide}, but you chose ${userSide}. Which is correct?`,
  e5VolumeInXray: 'This looks like a CT or MRI scan, not an X-ray.',
  e6Multiframe: 'This file has several frames; showing the first.',
  e7ForProcessing: 'This is a raw detector image and may look washed out.',
  e8Undecodable: "We couldn't read the image in this file.",
  e9Photo: 'Photos of X-ray films can be distorted.',
  e10BurnedIn: 'This image may have names or details printed on it.',
  e11OneAtATime: 'One X-ray at a time for now. Upload the next one after this.',
  // Product rule (harshit-pm, 3 Dec; exact): an X-ray ZIP with any other file in it
  zipOtherFiles: 'This ZIP contains other files. Please upload just the X-ray image file (.dcm, .png or .jpg).',

  // Photos (harshit-pm wording, 6 Dec; exact). P1: on PNG/JPEG photos, on every plane view. Flip moves ONLY the
  // image; the highlighted side always follows the side the user chose (B5).
  photoOrientationNote: 'Orientation not checked. If left and right look swapped, tap Flip.',
  flipImage: 'Flip image',
  // P4: a .heic / .heif pick uploads nothing (HEIC decoding is not built)
  heicMessage: "iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it again.",

  // Labels (X6)
  /** The page's h1 for screen readers (visually hidden): the confirmed view has no other heading. */
  viewTitle: 'Your X-ray on a reference skeleton',
  notesLabel: 'Notes about this image',
  badgeHint: 'Open About this model',
} as const

/**
 * About panel (D4). The ONLY place "female" may appear in X-ray mode. Values must match
 * public/demo/whole-skeleton/SOURCE.txt (tests/xray_labels.spec.ts `d4_about_matches_source_txt`).
 */
export const ABOUT_COPY = {
  title: 'About this model',
  close: 'Close',
  whatTitle: 'What you are looking at',
  what: 'A reference skeleton from a public dataset, the same one for everyone, with the body area of your X-ray highlighted.',
  sourceTitle: 'Source',
  datasetTitle: 'Visible Human Full-Skeleton 3D Bone Models, subject 02_Female',
  datasetBy: 'BoneHub bone surface models',
  datasetDoi: 'https://doi.org/10.57967/hf/10464',
  paperBy: 'Source CT paper',
  paperDoi: 'https://doi.org/10.1038/s41597-022-01905-2',
  nlm: 'Visible Human Project, U.S. National Library of Medicine (NLM).',
  subject: 'female subject, Visible Human',
  licence: 'Licence: CC BY 4.0.',
  processing: 'The bone surfaces were converted and decimated for this viewer. They were not repaired, and both elbows are incomplete.',
  choiceTitle: 'Your choice',
  regionFromUser: 'Region chosen by: you',
  regionFromFile: 'Region chosen by: from the file, confirmed by you',
  notOnBody: 'Not placed on the body',
  choiceLine: (region: string, side: string, view: string) => `${region}${side ? `, ${side}` : ''}, ${view} view`,
  changesTitle: 'Changes',
  /** B4: one line per change the user made after viewing, or a field that differs from the file. */
  changeLine: (field: string, from: string, to: string) => `${field} changed from ${from} to ${to}.`,
  fileOverride: (field: string, fileValue: string, userValue: string) => `${field}: the file says ${fileValue}, you chose ${userValue}.`,
  noChanges: 'No changes.',
} as const

export function viewName(view: string | null | undefined): string {
  return view === 'AP' ? 'AP' : view === 'PA' ? 'PA' : view === 'LAT' ? 'Lateral' : view === 'OBL' ? 'Oblique' : view === 'OTHER' ? 'Other' : '—'
}

/** Viewer copy for server warning codes (manifest `warnings[].code`). Unknown codes fall back to the server text. */
export const WARNING_COPY: Record<string, string> = {
  burned_in: XRAY_COPY.e10BurnedIn,
  for_processing: XRAY_COPY.e7ForProcessing,
  multiframe_first_only: XRAY_COPY.e6Multiframe,
  photo_distortion: XRAY_COPY.e9Photo,
  elbow_partial: XRAY_COPY.elbowNote,
  adult_reference: XRAY_COPY.adultNote,
  orientation_not_verified: XRAY_COPY.orientationNotVerified,
}

/** Viewer copy for server `error_code`s on a failed X-ray job / refused upload. */
export const ERROR_COPY: Record<string, string> = {
  xray_one_at_a_time: XRAY_COPY.e11OneAtATime,
  xray_unreadable: XRAY_COPY.e8Undecodable,
  xray_volume: XRAY_COPY.e5VolumeInXray,
  xray_zip_other_files: XRAY_COPY.zipOtherFiles,
}

export function sideName(side: string | null | undefined): string {
  return side === 'L' ? 'Left' : side === 'R' ? 'Right' : side === 'B' ? 'Both' : '—'
}
