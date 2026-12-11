// Drawing the doctor tools over a view (ANN-85): the same 2D shapes go to the live SVG overlay and to the snapshot.
import type { Vec3 } from '../lib/coords'
import { formatValue, measureValue } from './measure'
import { TOOLS_COPY } from './toolsCopy'
import type { Annotation, Measurement, ToolView } from './workspace'

export interface P2 {
  x: number
  y: number
}

/** A pointer position resolved on a view: the LPS point and, on a slice, the orientation it was picked on. */
export interface PickResult {
  lps: Vec3
  plane?: 0 | 1 | 2
}

/**
 * What a view provides to the tools. Coordinates are CSS pixels relative to the view's canvas.
 * `project` returns one entry per place the points are shown (a multi-slice layout can show a point in several
 * tiles; a measurement placed on a slice only shows on slices of the same orientation through its points).
 */
export interface ViewAdapter {
  canvas(): HTMLCanvasElement | null
  pick(clientX: number, clientY: number): Promise<PickResult | null> | PickResult | null
  project(points: Vec3[], plane: 0 | 1 | 2 | undefined, kind: 'measure' | 'pin'): P2[][]
  /** pixels of the view as drawn now (device pixels) */
  capture(): HTMLCanvasElement | ImageData | null
}

export interface Shape2D {
  id: string
  kind: 'distance' | 'angle' | 'pin' | 'pending'
  pts: P2[]
  label: string
  /** full text for a note pin (tooltip) */
  title?: string
  selected?: boolean
}

const short = (t: string) => (t.length > 28 ? `${t.slice(0, 27)}…` : t)

export function buildShapes(
  view: ToolView,
  adapter: ViewAdapter,
  measurements: Measurement[],
  annotations: Annotation[],
  pending: { kind: 'distance' | 'angle' | 'note'; points: Vec3[]; plane?: 0 | 1 | 2 } | null,
  selected: string | null,
): Shape2D[] {
  const out: Shape2D[] = []
  for (const m of measurements) {
    if (m.view !== view) continue
    const label = formatValue(m.kind, measureValue(m.kind, m.points))
    for (const pts of adapter.project(m.points, m.plane, 'measure')) out.push({ id: m.id, kind: m.kind, pts, label, selected: selected === m.id })
  }
  for (const a of annotations) {
    for (const pts of adapter.project([a.lps], undefined, 'pin')) out.push({ id: a.id, kind: 'pin', pts, label: short(a.text), title: a.text, selected: selected === a.id })
  }
  if (pending && pending.points.length && pending.kind !== 'note') {
    for (const pts of adapter.project(pending.points, pending.plane, 'measure')) out.push({ id: 'pending', kind: 'pending', pts, label: '' })
  }
  return out
}

const NS = 'http://www.w3.org/2000/svg'
function el(name: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const e = document.createElementNS(NS, name)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v))
  if (text !== undefined) e.textContent = text
  return e
}

function labelAt(x: number, y: number, text: string, cls: string, title: string, id: string): SVGElement {
  const g = el('g', { transform: `translate(${x.toFixed(1)},${y.toFixed(1)})`, class: `m-tag ${cls}`, 'data-testid': cls === 'pin' ? 'note-label' : 'm-label', 'data-id': id })
  const tw = text.length * 7.4 + 14
  g.append(el('title', {}, title), el('rect', { x: -tw / 2, y: -12, width: tw, height: 22, rx: 11, class: 'm-label-bg' }), el('text', { 'text-anchor': 'middle', y: 4, class: 'm-label' }, text))
  return g
}

/** Replace the SVG overlay's content with these shapes. Handles carry data-id / data-index for dragging. */
export function renderSvg(svg: SVGSVGElement, shapes: Shape2D[], handles: boolean): void {
  const nodes: SVGElement[] = []
  shapes.forEach((s) => {
    const sel = s.selected ? ' selected' : ''
    if (s.kind === 'pin') {
      const p = s.pts[0]
      nodes.push(el('path', { d: `M${p.x},${p.y} l-7,-14 a8,8 0 1 1 14,0 z`, class: `pin${sel}`, 'data-id': s.id, 'data-testid': 'note-pin' }))
      nodes.push(labelAt(p.x, p.y - 30, s.label, 'pin', s.title ?? s.label, s.id))
      return
    }
    if (s.pts.length >= 2) nodes.push(el('polyline', { points: s.pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '), class: `m-line${s.kind === 'pending' ? ' pending' : ''}${sel}` }))
    if (s.kind !== 'pending') {
      const at = s.kind === 'angle' ? s.pts[1] : { x: (s.pts[0].x + s.pts[1].x) / 2, y: (s.pts[0].y + s.pts[1].y) / 2 }
      nodes.push(labelAt(at.x, at.y - 18, s.label, s.kind, `${s.label}. ${TOOLS_COPY.approxTip}`, s.id))
    }
    s.pts.forEach((p, i) => {
      const attrs: Record<string, string | number> = { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 5, class: `m-point${sel}` }
      nodes.push(el('circle', attrs))
      if (handles && s.kind !== 'pending') nodes.push(el('circle', { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 14, class: 'm-handle', 'data-id': s.id, 'data-index': i }))
    })
  })
  svg.replaceChildren(...nodes)
}

/** Draw the shapes onto a 2D canvas (snapshot), `scale` = device pixels per CSS pixel. */
export function drawShapes(ctx: CanvasRenderingContext2D, shapes: Shape2D[], scale: number): void {
  ctx.save()
  ctx.scale(scale, scale)
  ctx.lineCap = 'round'
  ctx.font = '700 13px system-ui, sans-serif'
  const tag = (x: number, y: number, text: string) => {
    const w = ctx.measureText(text).width + 14
    ctx.fillStyle = 'rgba(10,14,22,0.88)'
    ctx.strokeStyle = '#ffd23f'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.roundRect(x - w / 2, y - 12, w, 22, 11)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.fillText(text, x, y + 4)
  }
  for (const s of shapes) {
    if (s.kind === 'pending') continue
    if (s.kind === 'pin') {
      const p = s.pts[0]
      ctx.fillStyle = '#4fd1ff'
      ctx.beginPath()
      ctx.arc(p.x, p.y - 14, 7, 0, Math.PI * 2)
      ctx.moveTo(p.x - 6, p.y - 11)
      ctx.lineTo(p.x, p.y)
      ctx.lineTo(p.x + 6, p.y - 11)
      ctx.fill()
      tag(p.x, p.y - 30, s.label)
      continue
    }
    ctx.strokeStyle = '#ffd23f'
    ctx.lineWidth = 2.5
    ctx.beginPath()
    s.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
    ctx.stroke()
    ctx.fillStyle = '#ffd23f'
    for (const p of s.pts) {
      ctx.beginPath()
      ctx.arc(p.x, p.y, 4, 0, Math.PI * 2)
      ctx.fill()
    }
    const at = s.kind === 'angle' ? s.pts[1] : { x: (s.pts[0].x + s.pts[1].x) / 2, y: (s.pts[0].y + s.pts[1].y) / 2 }
    tag(at.x, at.y - 18, s.label)
  }
  ctx.restore()
}
