import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { Structure } from '../lib/manifest'
import type { VolumeResult } from '../lib/volume'
import { ModelEngine, type ClipRegion } from './engine'
import { loadGlb } from './loadGlb'
import { RESTORE_COPY, RestoreBudget, whenVisible } from './contextLoss'
import { clipRegion, type ClipState } from './clip'
import { writeEdgeLabels } from '../lib/orientation'
import { gltfToLps, lpsToGltf, type Vec3 } from '../lib/coords'
import type { ViewAdapter } from '../tools/overlay'

export type ViewPreset = 'anterior' | 'posterior' | 'left' | 'right' | 'superior' | 'inferior'

/** A camera pose in glTF metres (ANN-86 compare: synced between two panes). */
export interface CameraPose {
  position: [number, number, number]
  target: [number, number, number]
  up: [number, number, number]
  /** increases on every change, so the same pose set twice is still applied */
  seq: number
}

export interface StructureState {
  visible: boolean
  opacity: number
}

export interface ModelViewProps {
  glbUrl: string
  /** a light copy of the same model: shown first, then replaced by `glbUrl` without moving the camera */
  firstUrl?: string | null
  /** with a light copy on screen, the full model waits for this before it downloads */
  detailGate?: Promise<void>
  structures: Structure[]
  states: StructureState[]
  volume: VolumeResult | null
  lpsToGltf: number[][]
  clip: ClipState
  window: { centre: number; width: number }
  ctOpacity: number
  isolated: number
  selected: number
  preset: { name: ViewPreset; seq: number }
  dark: boolean
  reducedMotion: boolean
  lowPower: boolean
  onLoaded: (info: { ms: number; triangles: number }) => void
  /** the full model replaced the light one shown first, or could not be loaded (the light one stays) */
  onDetail?: (info: { triangles: number } | { error: string }) => void
  onError: (msg: string) => void
  onHover: (index: number, x: number, y: number) => void
  onPick: (index: number) => void
  onBounds: (b: THREE.Box3) => void
  /** 'erase': a click removes surface within eraseRadiusMm of the clicked point */
  tool: 'view' | 'erase'
  onErase: (index: number, point: THREE.Vector3) => void
  erasures: { index: number; center: THREE.Vector3; radius: number }[]
  hoverEnabled: boolean
  orientEl: React.RefObject<HTMLDivElement | null>
  /** a doctor tool is active (ANN-85): taps place points (ToolOverlay) instead of isolating or locating */
  toolActive: boolean
  /** doctor tools: picking, projection, capture and the camera for bookmarks */
  apiRef?: React.MutableRefObject<ModelApi | null>
  /** linked position (ANN-28): a click on a surface reports the hit point in glTF metres */
  onLocate?: (p: THREE.Vector3) => void
  /** linked position marker in glTF metres, or null */
  marker?: [number, number, number] | null
  /** compare (ANN-86): a pose from the other pane to apply; null leaves the camera alone */
  syncCamera?: CameraPose | null
  /** every camera change made here (drag, pinch, keys, presets); not called for an applied `syncCamera` */
  onCamera?: (pose: CameraPose) => void
}

export interface ModelCamera {
  position: Vec3
  target: Vec3
  up: Vec3
}

export interface ModelApi extends ViewAdapter {
  getCamera(): ModelCamera
  setCamera(c: ModelCamera): void
}

const PRESET_DIR: Record<ViewPreset, { dir: THREE.Vector3; up: THREE.Vector3 }> = {
  // glTF axes from LPS: +X = patient left, +Y = superior, +Z = anterior
  anterior: { dir: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(0, 1, 0) },
  posterior: { dir: new THREE.Vector3(0, 0, -1), up: new THREE.Vector3(0, 1, 0) },
  left: { dir: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0) },
  right: { dir: new THREE.Vector3(-1, 0, 0), up: new THREE.Vector3(0, 1, 0) },
  superior: { dir: new THREE.Vector3(0, 1, 0), up: new THREE.Vector3(0, 0, 1) },
  inferior: { dir: new THREE.Vector3(0, -1, 0), up: new THREE.Vector3(0, 0, 1) },
}

function countTriangles(e: ModelEngine): number {
  let n = 0
  for (const it of e.items) n += (it.mesh.geometry.index?.count ?? it.mesh.geometry.attributes.position.count) / 3
  return Math.round(n)
}

function Scene(props: ModelViewProps & { keep: Keep }) {
  const { gl, camera, size, invalidate } = useThree()
  const controls = useRef<OrbitControlsImpl>(null)
  const [engine, setEngine] = useState<ModelEngine | null>(null)
  const [detail, setDetail] = useState(0)
  const anim = useRef<{ from: THREE.Vector3; to: THREE.Vector3; upFrom: THREE.Vector3; upTo: THREE.Vector3; t0: number; dur: number } | null>(null)
  const propsRef = useRef(props)
  const pendingReady = useRef<{ t0: number; tris: number } | null>(null)
  propsRef.current = props

  // create engine + load model
  useEffect(() => {
    const cam = camera as THREE.PerspectiveCamera
    const e = new ModelEngine(gl, cam, {
      samples: props.lowPower ? 2 : 4,
      peelLayers: props.lowPower ? 2 : 4,
      aoScale: props.lowPower ? 0.5 : 1,
    })
    let cancelled = false
    const t0 = performance.now()
    const show = async (root: THREE.Group) => {
      e.setStructures(root, props.structures)
      propsRef.current.states.forEach((st, i) => {
        const it = e.items.find((x) => x.index === i)
        if (it) {
          it.visible = st.visible
          it.opacity = st.opacity
        }
      })
      e.rebuild()
      fit(e, cam, 'anterior', false)
      const pose = props.keep.pose
      if (pose) {
        // the view was rebuilt after the device dropped it: come back to where the camera was
        cam.position.set(...pose.position)
        cam.up.set(...pose.up)
        controls.current?.target.set(...pose.target)
        cam.lookAt(new THREE.Vector3(...pose.target))
        controls.current?.update()
      }
      await e.warmUp()
      if (cancelled) return
      if (!props.keep.reported) pendingReady.current = { t0, tris: countTriangles(e) }
      setEngine(e)
      propsRef.current.onBounds(e.bounds.clone())
      invalidate()
    }
    void (async () => {
      const first = props.firstUrl && props.firstUrl !== props.glbUrl ? await loadGlb(props.firstUrl).catch(() => null) : null
      if (cancelled) return
      if (first) {
        await show(first)
        await props.detailGate
      }
      if (cancelled) return
      try {
        const root = await loadGlb(props.glbUrl)
        if (cancelled) return
        if (!first) return await show(root)
        e.setStructures(root, props.structures)
        setDetail((d) => d + 1) // re-applies visibility, erased parts and the cut to the finer model
        propsRef.current.onBounds(e.bounds.clone())
        propsRef.current.onDetail?.({ triangles: countTriangles(e) })
      } catch (err) {
        if (cancelled) return
        const msg = `Could not load the 3D model: ${(err as Error)?.message ?? err}`
        if (first) propsRef.current.onDetail?.({ error: msg })
        else propsRef.current.onError(msg)
      }
    })().catch((err) => !cancelled && propsRef.current.onError(`Could not show the 3D model: ${err?.message ?? err}`))
    return () => {
      cancelled = true
      e.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.glbUrl, props.firstUrl])

  useEffect(() => {
    if (!engine) return
    const dpr = gl.getPixelRatio()
    engine.setSize(Math.max(1, Math.floor(size.width * dpr)), Math.max(1, Math.floor(size.height * dpr)))
    invalidate()
  }, [engine, size.width, size.height, gl, invalidate])

  useEffect(() => {
    if (!engine) return
    engine.setTheme(props.dark)
    invalidate()
  }, [engine, props.dark, invalidate])

  useEffect(() => {
    if (!engine) return
    props.states.forEach((s, i) => {
      const it = engine.items.find((x) => x.index === i)
      if (it) {
        it.visible = s.visible
        it.opacity = s.opacity
      }
    })
    engine.isolated = props.isolated
    engine.selected = props.selected
    engine.rebuild()
    invalidate()
  }, [engine, detail, props.states, props.isolated, props.selected, invalidate])

  const mk = props.marker
  useEffect(() => {
    if (!engine) return
    engine.setMarker(mk ? new THREE.Vector3(mk[0], mk[1], mk[2]) : null)
    invalidate()
  }, [engine, mk, invalidate])

  useEffect(() => {
    if (!engine) return
    engine.setErasures(props.erasures)
    invalidate()
  }, [engine, detail, props.erasures, invalidate])

  useEffect(() => {
    if (!engine || !props.volume) return
    engine.setVolume(props.volume, props.lpsToGltf)
    invalidate()
  }, [engine, props.volume, props.lpsToGltf, invalidate])

  useEffect(() => {
    if (!engine) return
    engine.setWindow(props.window.centre, props.window.width)
    engine.setCTOpacity(props.ctOpacity)
    invalidate()
  }, [engine, props.window, props.ctOpacity, invalidate])

  useEffect(() => {
    if (!engine) return
    const region: ClipRegion | null = clipRegion(props.clip, engine.bounds)
    engine.setClip(region)
    invalidate()
  }, [engine, detail, props.clip, invalidate])

  // camera changes: reported to the parent (compare sync) and as a read-only test hook on the view container
  const applying = useRef(false)
  const poseSeq = useRef(0)
  useEffect(() => {
    const c = controls.current
    if (!engine || !c) return
    const wrap = gl.domElement.closest('[data-testid="model-canvas"]') as HTMLElement | null
    let rest = 0
    const onChange = () => {
      if (propsRef.current.lowPower) {
        engine.moving = true
        clearTimeout(rest)
        rest = window.setTimeout(() => {
          engine.moving = false
          invalidate()
        }, 160)
      }
      const r = (v: THREE.Vector3) => [v.x, v.y, v.z] as [number, number, number]
      const pose: CameraPose = { position: r(camera.position), target: r(c.target), up: r(camera.up), seq: ++poseSeq.current }
      propsRef.current.keep.pose = pose
      if (wrap) wrap.dataset.camera = pose.position.map((v) => v.toFixed(4)).join(',')
      if (!applying.current) propsRef.current.onCamera?.(pose)
    }
    onChange()
    c.addEventListener('change', onChange)
    return () => {
      clearTimeout(rest)
      engine.moving = false
      c.removeEventListener('change', onChange)
    }
  }, [engine, gl, camera, invalidate])

  const sync = props.syncCamera
  useEffect(() => {
    const c = controls.current
    if (!engine || !c || !sync) return
    applying.current = true
    try {
      anim.current = null
      camera.position.set(...sync.position)
      camera.up.set(...sync.up)
      c.target.set(...sync.target)
      camera.lookAt(c.target)
      c.update()
      const wrap = gl.domElement.closest('[data-testid="model-canvas"]') as HTMLElement | null
      if (wrap) wrap.dataset.camera = sync.position.map((v) => v.toFixed(4)).join(',')
    } finally {
      applying.current = false
    }
    invalidate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, sync?.seq])

  // camera presets
  useEffect(() => {
    if (!engine || props.preset.seq === 0) return
    fit(engine, camera as THREE.PerspectiveCamera, props.preset.name, !props.reducedMotion)
    invalidate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.preset.seq])

  function fit(e: ModelEngine, cam: THREE.PerspectiveCamera, name: ViewPreset, animate: boolean) {
    const sphere = e.bounds.getBoundingSphere(new THREE.Sphere())
    const p = PRESET_DIR[name]
    // fit the box as seen from this direction (tighter than the bounding sphere)
    const sz = e.bounds.getSize(new THREE.Vector3())
    const right = new THREE.Vector3().crossVectors(p.up, p.dir).normalize()
    const extent = (axis: THREE.Vector3) => Math.abs(axis.x) * sz.x + Math.abs(axis.y) * sz.y + Math.abs(axis.z) * sz.z
    const w = extent(right), h = extent(p.up), depth = extent(p.dir)
    const aspect = Math.max(0.3, size.width / Math.max(1, size.height))
    const t = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)
    const dist = Math.max(h / 2 / t, w / 2 / (t * aspect)) * 1.12 + depth / 2
    const to = sphere.center.clone().addScaledVector(p.dir, dist)
    cam.near = dist / 50
    cam.far = dist * 6
    cam.updateProjectionMatrix()
    controls.current?.target.copy(sphere.center)
    if (animate) {
      anim.current = { from: cam.position.clone(), to, upFrom: cam.up.clone(), upTo: p.up.clone(), t0: performance.now(), dur: 450 }
    } else {
      cam.position.copy(to)
      cam.up.copy(p.up)
      cam.lookAt(sphere.center)
      controls.current?.update()
    }
  }

  useFrame(() => {
    const a = anim.current
    if (a) {
      const t = Math.min(1, (performance.now() - a.t0) / a.dur)
      const k = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      const target = controls.current?.target ?? new THREE.Vector3()
      // slerp around the target so the camera keeps its distance
      const r0 = a.from.clone().sub(target)
      const r1 = a.to.clone().sub(target)
      const q = new THREE.Quaternion().setFromUnitVectors(r0.clone().normalize(), r1.clone().normalize())
      const qk = new THREE.Quaternion().slerp(q, k)
      const len = THREE.MathUtils.lerp(r0.length(), r1.length(), k)
      camera.position.copy(target).add(r0.normalize().applyQuaternion(qk).multiplyScalar(len))
      camera.up.copy(a.upFrom).lerp(a.upTo, k).normalize()
      camera.lookAt(target)
      controls.current?.update()
      if (t >= 1) anim.current = null
      invalidate()
    }
    if (!engine) return
    engine.render()
    writeEdgeLabels(propsRef.current.orientEl.current, camera.quaternion)
    // read-only test hook: where the linked-position marker is drawn (CSS pixels in the canvas)
    const m = propsRef.current.marker
    if (m) {
      const v = new THREE.Vector3(m[0], m[1], m[2]).project(camera)
      ;(window as unknown as { __ctvModelMarker?: unknown }).__ctvModelMarker = { gltf: m, x: (v.x * 0.5 + 0.5) * size.width, y: (-v.y * 0.5 + 0.5) * size.height }
    } else (window as unknown as { __ctvModelMarker?: unknown }).__ctvModelMarker = null
    const pr = pendingReady.current
    if (pr) {
      // report "ready" only once the first full frame has been drawn
      pendingReady.current = null
      propsRef.current.keep.reported = true
      propsRef.current.onLoaded({ ms: performance.now() - pr.t0, triangles: pr.tris })
    }
  }, 1)

  // doctor tools (ANN-85): the model's adapter. Points travel as LPS mm through manifest.lps_to_gltf.
  useEffect(() => {
    const ref = props.apiRef
    if (!engine || !ref) return
    const el = gl.domElement
    const M = propsRef.current.lpsToGltf
    const api: ModelApi = {
      canvas: () => el,
      pick(clientX, clientY) {
        const rect = el.getBoundingClientRect()
        const dpr = gl.getPixelRatio()
        const x = (clientX - rect.left) * dpr, y = (clientY - rect.top) * dpr
        const idx = engine.pick(x, y)
        if (idx < 0) return null
        const p = engine.surfacePoint(idx, x, y)
        return p ? { lps: gltfToLps(M, [p.x, p.y, p.z]) } : null
      },
      project(points) {
        const out = []
        for (const lps of points) {
          const g = lpsToGltf(M, lps)
          const v = new THREE.Vector3(g[0], g[1], g[2]).project(camera)
          if (v.z > 1 || v.z < -1) return []
          out.push({ x: (v.x * 0.5 + 0.5) * el.clientWidth, y: (-v.y * 0.5 + 0.5) * el.clientHeight })
        }
        return [out]
      },
      capture() {
        engine.moving = false
        engine.render()
        return el
      },
      getCamera: () => ({
        position: camera.position.toArray() as Vec3,
        target: (controls.current?.target ?? new THREE.Vector3()).toArray() as Vec3,
        up: camera.up.toArray() as Vec3,
      }),
      setCamera(c) {
        anim.current = null
        camera.position.set(...c.position)
        camera.up.set(...c.up)
        controls.current?.target.set(...c.target)
        camera.lookAt(new THREE.Vector3(...c.target))
        controls.current?.update()
        invalidate()
      },
    }
    ref.current = api
    return () => {
      if (ref.current === api) ref.current = null
    }
  }, [engine, gl, camera, invalidate, props.apiRef])

  // keyboard: arrows orbit, + / - zoom (the view container is focusable)
  useEffect(() => {
    const wrap = gl.domElement.closest('[data-testid="model-canvas"]') as HTMLElement | null
    if (!wrap) return
    const onKey = (ev: KeyboardEvent) => {
      const c = controls.current
      if (!c) return
      const target = c.target
      const off = camera.position.clone().sub(target)
      const step = THREE.MathUtils.degToRad(ev.shiftKey ? 45 : 15)
      const right = new THREE.Vector3().crossVectors(camera.up, off).normalize()
      let handled = true
      if (ev.key === 'ArrowLeft') off.applyAxisAngle(camera.up, -step)
      else if (ev.key === 'ArrowRight') off.applyAxisAngle(camera.up, step)
      else if (ev.key === 'ArrowUp') { off.applyAxisAngle(right, -step); camera.up.applyAxisAngle(right, -step) }
      else if (ev.key === 'ArrowDown') { off.applyAxisAngle(right, step); camera.up.applyAxisAngle(right, step) }
      else if (ev.key === '+' || ev.key === '=') off.multiplyScalar(0.85)
      else if (ev.key === '-' || ev.key === '_') off.multiplyScalar(1 / 0.85)
      else handled = false
      if (!handled) return
      ev.preventDefault()
      camera.position.copy(target).add(off)
      camera.lookAt(target)
      c.update()
      invalidate()
    }
    wrap.addEventListener('keydown', onKey)
    return () => wrap.removeEventListener('keydown', onKey)
  }, [gl, camera, invalidate])

  // pointer: hover tooltip + click to isolate
  useEffect(() => {
    if (!engine) return
    const el = gl.domElement
    let raf = 0
    let last: PointerEvent | null = null
    let down: { x: number; y: number; t: number } | null = null
    const pickAt = (ev: PointerEvent) => {
      const rect = el.getBoundingClientRect()
      const dpr = gl.getPixelRatio()
      return engine.pick((ev.clientX - rect.left) * dpr, (ev.clientY - rect.top) * dpr)
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerType !== 'mouse' || ev.buttons || !propsRef.current.hoverEnabled) return
      last = ev
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        if (!last) return
        const idx = pickAt(last)
        const rect = el.getBoundingClientRect()
        if (idx !== engine.hovered) {
          engine.hovered = idx
          engine.rebuild()
          invalidate()
        }
        el.style.cursor = propsRef.current.toolActive ? 'crosshair' : idx >= 0 ? (propsRef.current.tool === 'erase' ? 'crosshair' : 'pointer') : 'grab'
        propsRef.current.onHover(idx, last.clientX - rect.left, last.clientY - rect.top)
      })
    }
    const onLeave = () => {
      engine.hovered = -1
      engine.rebuild()
      invalidate()
      propsRef.current.onHover(-1, 0, 0)
    }
    const onDown = (ev: PointerEvent) => {
      down = { x: ev.clientX, y: ev.clientY, t: performance.now() }
    }
    const onUp = (ev: PointerEvent) => {
      if (!down) return
      const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y)
      if (moved < 6 && performance.now() - down.t < 600) {
        const idx = pickAt(ev)
        if (propsRef.current.toolActive || (ev as PointerEvent & { ctvToolTap?: boolean }).ctvToolTap) {
          // the doctor tools' overlay places the point
        } else if (propsRef.current.tool === 'erase') {
          if (idx >= 0) {
            const rect = el.getBoundingClientRect()
            const dpr = gl.getPixelRatio()
            const p = engine.surfacePoint(idx, (ev.clientX - rect.left) * dpr, (ev.clientY - rect.top) * dpr)
            if (p) propsRef.current.onErase(idx, p)
          }
        } else {
          if (idx >= 0 && propsRef.current.onLocate) {
            const rect = el.getBoundingClientRect()
            const dpr = gl.getPixelRatio()
            const p = engine.surfacePoint(idx, (ev.clientX - rect.left) * dpr, (ev.clientY - rect.top) * dpr)
            if (p) propsRef.current.onLocate(p)
          }
          propsRef.current.onPick(idx)
        }
      }
      down = null
    }
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerleave', onLeave)
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointerup', onUp)
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerleave', onLeave)
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointerup', onUp)
    }
  }, [engine, gl, invalidate])

  return (
    <OrbitControls
      ref={controls as never}
      makeDefault
      enableDamping={!props.reducedMotion}
      dampingFactor={0.12}
      rotateSpeed={0.8}
      zoomSpeed={0.9}
      minDistance={0.05}
      maxDistance={20}
    />
  )
}

/** What survives when the 3D view is rebuilt after the device dropped its graphics context. */
interface Keep {
  pose: CameraPose | null
  reported: boolean
}

export default function ModelView(props: ModelViewProps) {
  const dpr = useMemo<[number, number]>(() => (props.lowPower ? [1, 1.5] : [1, 2]), [props.lowPower])
  const keep = useRef<Keep>({ pose: null, reported: false })
  // a lost graphics context (see contextLoss.ts): a fresh canvas with the same camera
  const [epoch, setEpoch] = useState(0)
  const [lost, setLost] = useState<'no' | 'restoring' | 'stopped'>('no')
  const current = useRef(0)
  current.current = epoch
  const budget = useRef(new RestoreBudget())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (lost !== 'restoring') return
    return whenVisible(() => {
      setEpoch((n) => n + 1)
      setLost('no')
    })
  }, [lost])

  return (
    <>
      <Canvas
        key={epoch}
        className="model-canvas"
        frameloop="demand"
        dpr={dpr}
        camera={{ fov: 30, position: [0, 0, 3], near: 0.01, far: 50 }}
        gl={{ antialias: false, alpha: false, stencil: true, powerPreference: 'high-performance', preserveDrawingBuffer: true }}
        onCreated={({ gl }) => {
          gl.toneMapping = THREE.NoToneMapping
          gl.outputColorSpace = THREE.SRGBColorSpace
          gl.domElement.addEventListener('webglcontextlost', (ev) => {
            ev.preventDefault()
            // a canvas that is being replaced also reports a lost context: only the one on screen counts
            if (!mounted.current || current.current !== epoch) return
            setLost(budget.current.allow() ? 'restoring' : 'stopped')
          })
        }}
        aria-hidden="true"
      >
        <Scene {...props} keep={keep.current} />
      </Canvas>
      {lost !== 'no' && (
        <div className="loading" role="status" data-testid="model-restoring">
          {RESTORE_COPY[lost]}
        </div>
      )}
    </>
  )
}
