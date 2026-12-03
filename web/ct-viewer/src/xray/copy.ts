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
} as const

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
}

export function sideName(side: string | null | undefined): string {
  return side === 'L' ? 'Left' : side === 'R' ? 'Right' : side === 'B' ? 'Both' : '—'
}
