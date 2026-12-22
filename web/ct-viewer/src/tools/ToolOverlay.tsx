import { useEffect, useRef } from 'react'
import type { Vec3 } from '../lib/coords'
import { buildShapes, renderSvg, type PickResult, type Shape2D, type ViewAdapter } from './overlay'
import type { Annotation, Measurement, ToolView } from './workspace'

export type ActiveTool = 'distance' | 'angle' | 'note' | null

export interface Pending {
  kind: 'distance' | 'angle' | 'note'
  view: ToolView
  points: Vec3[]
  plane?: 0 | 1 | 2
}

interface Props {
  view: ToolView
  active: boolean
  adapter: React.RefObject<ViewAdapter | null>
  measurements: Measurement[]
  annotations: Annotation[]
  pending: Pending | null
  selected: string | null
  tool: ActiveTool
  /** false: this layout cannot take points (the tool buttons say why) */
  canPlace: boolean
  editable: boolean
  onPick: (view: ToolView, p: PickResult) => void
  onMove: (id: string, index: number, p: PickResult) => void
  onSelect: (id: string) => void
  /** latest shapes per view, for the snapshot */
  shapes: React.MutableRefObject<Record<string, Shape2D[]>>
}

/**
 * SVG overlay of the measurements and notes on one view (ANN-85). A short tap with a tool active places a point
 * (drags still rotate, pan or scroll the view underneath); dragging a point's handle moves it.
 */
export default function ToolOverlay(p: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const pRef = useRef(p)
  pRef.current = p

  // redraw every frame while the view is shown: the camera, zoom or slice can change at any time
  useEffect(() => {
    if (!p.active) return
    let raf = 0
    let last = ''
    const frame = () => {
      raf = requestAnimationFrame(frame)
      const svg = svgRef.current
      const cur = pRef.current
      const ad = cur.adapter.current
      const canvas = ad?.canvas()
      if (!svg || !ad || !canvas) return
      const wrap = svg.parentElement!.getBoundingClientRect()
      const r = canvas.getBoundingClientRect()
      const box = `${r.left - wrap.left},${r.top - wrap.top},${r.width},${r.height}`
      let shapes: Shape2D[] = []
      try {
        shapes = buildShapes(cur.view, ad, cur.measurements, cur.annotations, cur.pending && cur.pending.view === cur.view ? cur.pending : null, cur.selected)
      } catch {
        shapes = []
      }
      cur.shapes.current[cur.view] = shapes
      // rounded to a tenth of a pixel, so sub-pixel jitter does not rebuild the handles under the pointer
      const key = box + JSON.stringify(shapes, (_k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)) + cur.editable
      if (key === last) return
      last = key
      Object.assign(svg.style, { left: `${r.left - wrap.left}px`, top: `${r.top - wrap.top}px`, width: `${r.width}px`, height: `${r.height}px` })
      renderSvg(svg, shapes, cur.editable)
    }
    frame()
    return () => cancelAnimationFrame(raf)
  }, [p.active])

  // placing points: a short tap on the view with a tool active
  useEffect(() => {
    const wrap = svgRef.current?.parentElement
    if (!wrap) return
    let down: { x: number; y: number; t: number; id: number } | null = null
    const onDown = (e: PointerEvent) => {
      const cur = pRef.current
      if (!cur.tool || !cur.canPlace || (e.target as Element).closest?.('.m-handle, .pin, button, input, select, a')) return
      if (e.button > 0) return
      down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId }
    }
    const onUp = async (e: PointerEvent) => {
      const d = down
      down = null
      const cur = pRef.current
      if (!d || d.id !== e.pointerId || !cur.tool || !cur.canPlace) return
      // the view underneath must not also act on this tap (the 3D model gets its props a frame later)
      ;(e as PointerEvent & { ctvToolTap?: boolean }).ctvToolTap = true
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 700) return
      const hit = await cur.adapter.current?.pick(e.clientX, e.clientY)
      if (hit) pRef.current.onPick(cur.view, hit)
    }
    wrap.addEventListener('pointerdown', onDown, true)
    wrap.addEventListener('pointerup', onUp, true)
    return () => {
      wrap.removeEventListener('pointerdown', onDown, true)
      wrap.removeEventListener('pointerup', onUp, true)
    }
  }, [])

  // moving a point: drag its handle; tapping a note pin selects it
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    // a handle drag starts after a few pixels; a tap on a handle with a tool active places a point there
    let drag: { id: string; index: number; pointer: number; x: number; y: number; moving: boolean } | null = null
    let busy = false
    const onDown = (e: PointerEvent) => {
      const t = e.target as SVGElement
      const id = t.getAttribute('data-id')
      if (!id) return
      e.stopPropagation()
      e.preventDefault()
      if (!pRef.current.tool) pRef.current.onSelect(id)
      if (t.classList.contains('m-handle') || pRef.current.tool) {
        drag = { id, index: Number(t.getAttribute('data-index') ?? -1), pointer: e.pointerId, x: e.clientX, y: e.clientY, moving: false }
        // the overlay redraws its handles while dragging, so follow the pointer on the window
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }
    }
    const onMove = async (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointer || busy || drag.index < 0) return
      if (!drag.moving && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return
      drag.moving = true
      busy = true
      try {
        const hit = await pRef.current.adapter.current?.pick(e.clientX, e.clientY)
        if (hit && drag) pRef.current.onMove(drag.id, drag.index, hit)
      } finally {
        busy = false
      }
    }
    const onUp = async (e: PointerEvent) => {
      const d = drag
      if (!d || e.pointerId !== d.pointer) return
      drag = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      const cur = pRef.current
      if (d.moving) {
        // the last move may have been skipped while a pick was running: finish exactly where the pointer let go
        const hit = await cur.adapter.current?.pick(e.clientX, e.clientY)
        if (hit) pRef.current.onMove(d.id, d.index, hit)
        return
      }
      if (!cur.tool || !cur.canPlace) return
      const hit = await cur.adapter.current?.pick(e.clientX, e.clientY)
      if (hit) pRef.current.onPick(cur.view, hit)
    }
    svg.addEventListener('pointerdown', onDown)
    return () => {
      svg.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  return <svg ref={svgRef} className={`tool-layer ${p.tool && p.canPlace ? 'placing' : ''}`} data-testid={`tool-layer-${p.view}`} aria-hidden="true" />
}
