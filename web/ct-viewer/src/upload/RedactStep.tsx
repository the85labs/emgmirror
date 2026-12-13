import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import {
  blackoutRGBA,
  boxFromPoints,
  defaultBox,
  dicomPreviewRGBA,
  keyStep,
  moveBox,
  needsAcknowledgement,
  readDicom,
  redactDicom,
  RedactError,
  resizeBox,
  UNREADABLE_MESSAGE,
  type Box,
  type BurnedIn,
  type DicomImage,
} from '../lib/redact'
import { encodeGreyPng, rgbaToGrey } from '../lib/png'
import './redact.css'

/** ANN-78: the exact instruction. The user covers what they see; nothing is searched for or found for them. */
export const REDACT_PROMPT = 'Cover any names or details printed on your X-ray.'

type Source =
  | { kind: 'bitmap'; W: number; H: number; bitmap: ImageBitmap }
  | { kind: 'dicom'; W: number; H: number; bytes: Uint8Array; info: DicomImage }

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; src: Source; burnedIn: BurnedIn }

type Drag =
  | { mode: 'draw'; x0: number; y0: number; id: number }
  | { mode: 'move'; id: number; px: number; py: number; start: Box }
  | { mode: 'resize'; id: number; px: number; py: number; start: Box }

interface Item {
  id: number
  box: Box
}

async function loadSource(file: File): Promise<{ src: Source; burnedIn: BurnedIn }> {
  if (/\.dcm$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const info = readDicom(bytes)
    return { src: { kind: 'dicom', W: info.cols, H: info.rows, bytes, info }, burnedIn: info.burnedIn }
  }
  let bitmap: ImageBitmap
  try {
    // EXIF orientation is applied here, so the boxes line up with what the user sees and with the PNG that is sent
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    throw new RedactError("This image couldn't be opened. Choose another file.")
  }
  return { src: { kind: 'bitmap', W: bitmap.width, H: bitmap.height, bitmap }, burnedIn: 'unknown' }
}

/**
 * Long side, in pixels, of the PNG sent for a photo or image (Demo 003). A phone photo is 12 MP or more: as an RGBA
 * PNG that is 6-20 MB, too slow over a phone connection and a tunnel, and more than the display needs (the server
 * shows at most 4096 px, in greyscale). Larger images are scaled down and sent as an 8-bit greyscale PNG (about a
 * third of the bytes; the server converts every PNG / JPEG X-ray to greyscale anyway). Smaller images are sent at
 * their own size and colour, as before.
 */
export const UPLOAD_MAX_LONG_SIDE = 2560

/** Upload size for a `W` x `H` image: scaled so the long side is at most `UPLOAD_MAX_LONG_SIDE`. */
export function uploadSize(W: number, H: number): { w: number; h: number; scale: number } {
  const scale = Math.min(1, UPLOAD_MAX_LONG_SIDE / Math.max(W, H))
  return scale < 1 ? { w: Math.max(1, Math.round(W * scale)), h: Math.max(1, Math.round(H * scale)), scale } : { w: W, h: H, scale: 1 }
}

/** The bytes that are uploaded: only the covered image. PNG / JPEG become a new PNG (no EXIF or text chunks). */
export async function redactedUpload(src: Source, boxes: Box[]): Promise<{ blob: Blob; name: string }> {
  if (src.kind === 'dicom') {
    const out = redactDicom(src.bytes, src.info, boxes)
    return { blob: new Blob([out as BlobPart], { type: 'application/dicom' }), name: 'xray.dcm' }
  }
  // cover at full size first, so scaling down can never blend covered pixels into the picture
  const full = document.createElement('canvas')
  full.width = src.W
  full.height = src.H
  const fctx = full.getContext('2d', { willReadFrequently: true })!
  fctx.drawImage(src.bitmap, 0, 0)
  const fimg = fctx.getImageData(0, 0, src.W, src.H)
  blackoutRGBA(fimg.data, src.W, src.H, boxes)
  fctx.putImageData(fimg, 0, 0)
  const { w: W, h: H, scale } = uploadSize(src.W, src.H)
  if (scale < 1) {
    const small = document.createElement('canvas')
    small.width = W
    small.height = H
    const ctx = small.getContext('2d', { willReadFrequently: true })!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(full, 0, 0, W, H)
    const img = ctx.getImageData(0, 0, W, H)
    // and again at the upload size, so every pixel a box touches is solid black (left / top edges round down,
    // right / bottom edges up), not a grey blend at the box edge
    blackoutRGBA(img.data, W, H, boxes.map((b) => ({ x: b.x * scale, y: b.y * scale, w: b.w * scale, h: b.h * scale })))
    full.width = full.height = 0 // free both canvases early (phones)
    small.width = small.height = 0
    const png = encodeGreyPng(rgbaToGrey(img.data, W, H), W, H)
    return { blob: new Blob([png as BlobPart], { type: 'image/png' }), name: 'xray.png' }
  }
  const blob = await new Promise<Blob | null>((res) => full.toBlob(res, 'image/png'))
  if (!blob) throw new Error("The image couldn't be prepared for upload. Try a smaller image, or export it as PNG.")
  return { blob, name: 'xray.png' }
}

/**
 * Before an X-ray is uploaded: the user draws black boxes over anything printed on it (mouse, touch or keyboard).
 * Upload stays disabled until the user has drawn a box or pressed "Nothing to hide", unless the DICOM file says it
 * has no burned-in annotation. Only the covered image is handed to `onUpload`.
 */
export default function RedactStep(p: { file: File; onUpload: (blob: Blob, name: string) => void; onCancel: () => void }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [items, setItems] = useState<Item[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [nothing, setNothing] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const boxRefs = useRef(new Map<number, HTMLDivElement>())
  const drag = useRef<Drag | null>(null)
  const nextId = useRef(1)
  const focusId = useRef<number | null>(null)

  useEffect(() => {
    let live = true
    setLoad({ state: 'loading' })
    setItems([])
    setNothing(false)
    loadSource(p.file)
      .then((r) => live && setLoad({ state: 'ready', ...r }))
      .catch((e) => live && setLoad({ state: 'error', message: e instanceof RedactError ? e.message : UNREADABLE_MESSAGE }))
    return () => {
      live = false
    }
  }, [p.file])

  const src = load.state === 'ready' ? load.src : null

  // paint the (uncovered) image once; boxes are drawn on top as opaque black elements
  useEffect(() => {
    const c = canvasRef.current
    if (!src || !c) return
    c.width = src.W
    c.height = src.H
    const ctx = c.getContext('2d')!
    if (src.kind === 'bitmap') ctx.drawImage(src.bitmap, 0, 0)
    else ctx.putImageData(new ImageData(dicomPreviewRGBA(src.bytes, src.info), src.W, src.H), 0, 0)
  }, [src])

  useEffect(() => {
    if (focusId.current === null) return
    boxRefs.current.get(focusId.current)?.focus()
    focusId.current = null
  })

  const required = load.state === 'ready' && needsAcknowledgement(load.burnedIn)
  const acknowledged = items.length > 0 || nothing || !required
  const step = src ? keyStep(src.W, src.H) : 1

  const toImage = (e: { clientX: number; clientY: number }) => {
    const r = stageRef.current!.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * src!.W, y: ((e.clientY - r.top) / r.height) * src!.H }
  }

  function setBox(id: number, box: Box) {
    setItems((list) => list.map((it) => (it.id === id ? { ...it, box } : it)))
  }

  function addBox() {
    if (!src) return
    const id = nextId.current++
    setItems((list) => [...list, { id, box: defaultBox(src.W, src.H, list.length) }])
    setSelected(id)
    setNothing(false)
    focusId.current = id
  }

  function removeBox(id: number) {
    setItems((list) => list.filter((it) => it.id !== id))
    setSelected(null)
    addRef.current?.focus()
  }

  function onStageDown(e: PointerEvent<HTMLDivElement>) {
    if (!src || e.button > 0) return
    const target = e.target as HTMLElement
    const boxEl = target.closest<HTMLElement>('[data-box-id]')
    const pt = toImage(e)
    stageRef.current!.setPointerCapture?.(e.pointerId)
    e.preventDefault()
    if (boxEl) {
      const id = Number(boxEl.dataset.boxId)
      const it = items.find((i) => i.id === id)!
      setSelected(id)
      boxEl.focus()
      drag.current = { mode: target.dataset.handle ? 'resize' : 'move', id, px: pt.x, py: pt.y, start: it.box }
      return
    }
    drag.current = { mode: 'draw', x0: pt.x, y0: pt.y, id: -1 }
  }

  function onStageMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || !src) return
    const pt = toImage(e)
    if (d.mode === 'draw') {
      if (Math.abs(pt.x - d.x0) < 3 && Math.abs(pt.y - d.y0) < 3) return
      const box = boxFromPoints(d.x0, d.y0, pt.x, pt.y, src.W, src.H)
      if (d.id < 0) {
        const id = nextId.current++
        drag.current = { ...d, id }
        setItems((list) => [...list, { id, box }])
        setSelected(id)
        setNothing(false)
      } else setBox(d.id, box)
    } else if (d.mode === 'move') setBox(d.id, moveBox(d.start, pt.x - d.px, pt.y - d.py, src.W, src.H))
    else setBox(d.id, resizeBox(d.start, pt.x - d.px, pt.y - d.py, src.W, src.H))
  }

  function onStageUp(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    drag.current = null
    stageRef.current?.releasePointerCapture?.(e.pointerId)
    if (d?.mode === 'draw' && d.id < 0) setSelected(null)
  }

  function onBoxKey(e: KeyboardEvent<HTMLDivElement>, it: Item) {
    if (!src) return
    const dir: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    if (dir[e.key]) {
      e.preventDefault()
      const [dx, dy] = dir[e.key]
      setBox(it.id, e.shiftKey ? resizeBox(it.box, dx * step, dy * step, src.W, src.H) : moveBox(it.box, dx * step, dy * step, src.W, src.H))
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      removeBox(it.id)
    }
  }

  async function upload() {
    if (!src || !acknowledged || preparing) return
    setPreparing(true)
    setError(null)
    try {
      const { blob, name } = await redactedUpload(
        src,
        items.map((i) => i.box),
      )
      p.onUpload(blob, name)
    } catch (e) {
      setError((e as Error).message)
      setPreparing(false)
    }
  }

  const status = useMemo(() => {
    if (items.length) return `${items.length} ${items.length === 1 ? 'box' : 'boxes'} drawn. Covered areas are sent as solid black.`
    if (nothing) return 'You confirmed there is nothing to hide.'
    return required ? 'Draw a box over anything printed on the image, or press "Nothing to hide".' : 'This file says it has no printed details. You can still cover anything you see.'
  }, [items.length, nothing, required])

  return (
    <section className="redact" aria-labelledby="redact-title" data-testid="redact-step">
      <h2 id="redact-title" className="redact-title">
        {REDACT_PROMPT}
      </h2>
      {load.state === 'loading' && <p className="pc-note">Opening the image…</p>}
      {load.state === 'error' && (
        <p className="redact-error" role="alert">
          {load.message}
        </p>
      )}
      {src && (
        <>
          <p className="redact-help" id="redact-help">
            Drag on the image to draw a black box. Drag a box to move it, or its corner to resize it. With the keyboard: press
            "Add a box", then use the arrow keys to move it, Shift + arrow keys to resize it, and Delete to remove it.
          </p>
          <div
            ref={stageRef}
            className="redact-stage"
            style={{ aspectRatio: `${src.W} / ${src.H}`, width: `min(100%, ${((60 * src.W) / src.H).toFixed(3)}vh)` }}
            onPointerDown={onStageDown}
            onPointerMove={onStageMove}
            onPointerUp={onStageUp}
            onPointerCancel={onStageUp}
            data-testid="redact-stage"
            data-width={src.W}
            data-height={src.H}
          >
            <canvas ref={canvasRef} className="redact-canvas" role="img" aria-label="Your X-ray. Black boxes show what will be covered." />
            {items.map((it, n) => (
              <div
                key={it.id}
                ref={(el) => {
                  if (el) boxRefs.current.set(it.id, el)
                  else boxRefs.current.delete(it.id)
                }}
                className={`redact-box ${selected === it.id ? 'on' : ''}`}
                role="button"
                tabIndex={0}
                aria-label={`Box ${n + 1} of ${items.length}: ${it.box.w} by ${it.box.h} pixels at ${it.box.x}, ${it.box.y}. Arrow keys move it, Shift + arrow keys resize it, Delete removes it.`}
                aria-describedby="redact-help"
                data-box-id={it.id}
                data-box={`${it.box.x},${it.box.y},${it.box.w},${it.box.h}`}
                onFocus={() => setSelected(it.id)}
                onKeyDown={(e) => onBoxKey(e, it)}
                style={{
                  left: `${(it.box.x / src.W) * 100}%`,
                  top: `${(it.box.y / src.H) * 100}%`,
                  width: `${(it.box.w / src.W) * 100}%`,
                  height: `${(it.box.h / src.H) * 100}%`,
                }}
              >
                <span className="redact-handle" data-handle="1" aria-hidden="true" />
              </div>
            ))}
          </div>
          <div className="drop-actions redact-tools">
            <button ref={addRef} type="button" onClick={addBox}>
              Add a box
            </button>
            <button type="button" disabled={selected === null} onClick={() => selected !== null && removeBox(selected)}>
              Remove box
            </button>
            <button type="button" aria-pressed={nothing} disabled={items.length > 0} onClick={() => setNothing((v) => !v)}>
              Nothing to hide
            </button>
          </div>
          <p className="redact-status" role="status" aria-live="polite" data-testid="redact-status">
            {status}
          </p>
        </>
      )}
      {error && (
        <p className="redact-error" role="alert">
          {error}
        </p>
      )}
      <div className="drop-actions series-actions">
        <button className="primary" disabled={!src || !acknowledged || preparing} onClick={() => void upload()}>
          {preparing ? 'Preparing…' : 'Upload this X-ray'}
        </button>
        <button type="button" onClick={p.onCancel}>
          Choose another file
        </button>
      </div>
    </section>
  )
}
