import { XRAY_COPY } from '../ui/copy'

/**
 * Client-side refusals before anything is uploaded (ANN-67): iPhone HEIC photos (P4) and several photos chosen at
 * once (E11, one X-ray at a time). Several DICOM files are left alone: they may be a CT series. The server makes the
 * same E11 check for ZIPs.
 */
export function xrayUploadRefusal(files: File[], fromFolder: boolean): string | null {
  if (files.some((f) => /\.(heic|heif)$/i.test(f.name) || /^image\/hei[cf]/i.test(f.type))) return XRAY_COPY.heic
  if (!fromFolder && files.length > 1 && files.every((f) => /\.(png|jpe?g)$/i.test(f.name))) return XRAY_COPY.e11MultiUpload
  return null
}
