/**
 * Confirm-form chrome (field labels, buttons) for ANN-67 X4. OWNER: X4.
 * The AC strings (E1–E4, E10, …) are NOT here: they come from `copy.ts` (X6). This file holds only the form's own
 * labels, so X4 and X6 never edit the same file; tech-lead / X6 may fold it into `copy.ts` at integration.
 * Keep the D5 rules: none of these strings may use a banned word (see tests/copy_lint.spec.ts).
 */
import type { Side, View } from './contract'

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
  suggestion: (parts: string) => `The file's description suggests: ${parts}.`,
  useSuggestion: 'Use this suggestion',
  tagsDisagree: (a: string, b: string) => `The file has two different sides: ${a} and ${b}.`,
  confirm: 'Confirm',
  saving: 'Saving…',
} as const

export const VIEW_NAMES: Record<View, string> = { AP: 'AP', PA: 'PA', LAT: 'Lateral', OBL: 'Oblique', OTHER: 'Other' }
export const VIEW_ORDER: View[] = ['AP', 'PA', 'LAT', 'OBL', 'OTHER']
export const SIDE_ORDER: Side[] = ['L', 'R', 'B']
