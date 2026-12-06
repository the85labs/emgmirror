/**
 * Confirm-form chrome (field labels, buttons) for ANN-67 X4. OWNER: X4.
 * The AC strings (E1–E4, E10, …) are NOT here: they come from `copy.ts` (X6). This file holds only the form's own
 * labels, so X4 and X6 never edit the same file; tech-lead / X6 may fold it into `copy.ts` at integration.
 *
 * Plain strings only (no functions), so the D5 copy lint can scan every value. A `{name}` in a string is filled in by
 * `fill()` in ConfirmForm.tsx. None of these strings may use a banned word (tests/copy_lint.spec.ts).
 */
export const CONFIRM_COPY = {
  title: 'Check your X-ray details',
  intro: 'Choose the body area, view and side. The 3D reference view opens after you confirm.',
  thumbAlt: 'Your X-ray (thumbnail)',
  bodyArea: 'Body area',
  view: 'View',
  side: 'Side',
  choose: 'Choose…',
  noneOfThese: 'None of these (show the image only)',
  fromFile: 'from the file',
  required: 'Required',
  notesLabel: 'Notes about this image',
  suggestion: "The file's description suggests: {parts}.",
  useSuggestion: 'Use this suggestion',
  tagsDisagree: 'The file has two different sides: {a} and {b}.',
  confirm: 'Confirm',
  saving: 'Saving…',
} as const

/** View names as shown in the View list (keys are the contract's View codes). */
export const VIEW_NAMES: Record<string, string> = { AP: 'AP', PA: 'PA', LAT: 'Lateral', OBL: 'Oblique', OTHER: 'Other' }
