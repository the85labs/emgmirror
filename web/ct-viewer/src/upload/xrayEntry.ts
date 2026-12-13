// Demo 003: the X-ray entry on the upload page. Plain values (no React), so the Playwright specs can import them;
// the wording lives in XRAY_COPY (ui/copy.ts), where the X-ray copy lint checks it.
import { XRAY_COPY } from '../ui/copy'

/** `image/*` lets Android Chrome offer the camera and the photo gallery (an extension list opens a plain file
 * browser instead). DICOM X-rays are still chosen with "Choose a file". */
export const XRAY_ACCEPT = 'image/*'

export const XRAY_ENTRY = {
  button: XRAY_COPY.entryButton,
  title: XRAY_COPY.entryTitle,
  sub: XRAY_COPY.entrySub,
  hint: XRAY_COPY.entryHint,
  ctTitle: 'CT or MRI scan',
}
