// PNG snapshot of the current view (ANN-85): the view's pixels, the measurements and notes drawn on it, and a footer
// with "Research use only. Not for diagnosis." and the case label (a one-way study reference, no patient identifiers).
import { drawShapes, type Shape2D, type ViewAdapter } from './overlay'
import { TOOLS_COPY } from './toolsCopy'

const FOOTER_CSS = 28

export function snapshotCanvas(adapter: ViewAdapter, shapes: Shape2D[], caseLabel: string, when = new Date()): HTMLCanvasElement | null {
  const view = adapter.canvas()
  const src = adapter.capture()
  if (!view || !src) return null
  const w = src.width, h = src.height
  const scale = view.clientWidth > 0 ? w / view.clientWidth : 1
  const foot = Math.round(FOOTER_CSS * scale)
  const out = document.createElement('canvas')
  out.width = w
  out.height = h + foot
  const ctx = out.getContext('2d')!
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, w, h + foot)
  if (src instanceof HTMLCanvasElement) ctx.drawImage(src, 0, 0)
  else ctx.putImageData(src, 0, 0)
  drawShapes(ctx, shapes, scale)
  ctx.fillStyle = '#11151c'
  ctx.fillRect(0, h, w, foot)
  ctx.fillStyle = '#f2f4f7'
  ctx.font = `600 ${Math.round(12 * scale)}px system-ui, sans-serif`
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillText(TOOLS_COPY.footer, Math.round(10 * scale), h + foot / 2)
  ctx.textAlign = 'right'
  ctx.fillText(`${caseLabel} · ${when.toISOString().slice(0, 10)}`, w - Math.round(10 * scale), h + foot / 2)
  return out
}

export function fileName(caseLabel: string, when = new Date()): string {
  const safe = caseLabel.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()
  return `${safe || 'case'}-${when.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`
}

/** Save the canvas as a PNG download. */
export function download(canvas: HTMLCanvasElement, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) return reject(new Error('no image'))
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.append(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      resolve()
    }, 'image/png')
  })
}
