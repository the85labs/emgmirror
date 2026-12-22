// The 3D stage of the "Explain to patient" screen: plain three.js, no React and none of the viewer's cut, slice and
// translucency passes, so it starts fast and stays quick on a tablet. It draws on demand only.
//
// Each bone has a light copy (first picture, taps, and moving on a slow device) and a full one (at rest, and moving
// too while the device keeps up).
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { Line2 } from 'three/examples/jsm/lines/Line2.js'
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { RestoreBudget, whenVisible } from '../model/contextLoss'

export type Tool = 'turn' | 'mark' | 'draw'
export type Look = 'Front' | 'Back' | 'Right side' | 'Left side'
export const LOOKS: Look[] = ['Front', 'Back', 'Right side', 'Left side']

// glTF axes from LPS: +X = patient left, +Y = up, +Z = front
const DIR: Record<Look, [number, number, number]> = { Front: [0, 0, 1], Back: [0, 0, -1], 'Right side': [-1, 0, 0], 'Left side': [1, 0, 0] }

export const STAGE_COLOR = '#0b4d49'
const SLOW_FRAME_MS = 26

export interface PinAt {
  id: number
  x: number
  y: number
  /** the marked surface faces away from the viewer */
  behind: boolean
}

export interface StageEvents {
  onPick(id: string | null): void
  onMark(id: string, point: [number, number, number], normal: [number, number, number]): void
  onStroke(strokeId: number): void
  /** after every frame: where the numbered points are, and what the screen edges show */
  onFrame(pins: PinAt[], edges: { left: string; right: string }): void
  /** the user turned the model by hand */
  onTurn(): void
  onContext(state: 'ok' | 'restoring' | 'stopped'): void
}

interface BoneMesh {
  first: THREE.Mesh
  full: THREE.Mesh | null
  on: boolean
  box: THREE.Box3
}

interface Point {
  p: THREE.Vector3
  n: THREE.Vector3
}

export class ExplainStage {
  private host: HTMLElement
  private ev: StageEvents
  private gl!: THREE.WebGLRenderer
  private ctl!: OrbitControls
  private unbind: () => void = () => undefined
  private scene = new THREE.Scene()
  private cam = new THREE.PerspectiveCamera(28, 1, 0.01, 20)
  private bone = new THREE.MeshStandardMaterial({ color: '#efe6d2', roughness: 0.62 })
  private hot = new THREE.MeshStandardMaterial({ color: '#ffc7a8', roughness: 0.55 })
  private ink = new LineMaterial({ color: '#ff6a3d', linewidth: 5 })
  private bones = new Map<string, BoneMesh>()
  private points = new Map<number, Point>()
  private strokes = new Map<number, Line2>()
  private nextStroke = 1
  private picked: string | null = null
  private tool: Tool = 'turn'
  private queued = 0
  private anim = 0
  private moving = false
  private rest = 0
  private lastFrame = 0
  private frameMs = 0
  private slow = false
  private ray = new THREE.Raycaster()
  private ro: ResizeObserver
  private budget = new RestoreBudget()
  private cancelRestore: () => void = () => undefined
  private dead = false
  reducedMotion = false

  constructor(host: HTMLElement, ev: StageEvents) {
    this.host = host
    this.ev = ev
    this.scene.background = new THREE.Color(STAGE_COLOR)
    this.scene.add(new THREE.HemisphereLight('#fffaf0', '#2c6a65', 1.5))
    const key = new THREE.DirectionalLight('#ffffff', 2.6)
    key.position.set(-0.8, 1, 0.6)
    this.cam.add(key)
    this.cam.position.set(0, 0, 5)
    this.scene.add(this.cam)
    this.mount()
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(host)
  }

  // ------------------------------------------------------------ canvas
  private mount() {
    const gl = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    gl.setPixelRatio(Math.min(devicePixelRatio, 2))
    const el = gl.domElement
    el.setAttribute('aria-hidden', 'true')
    this.host.prepend(el)
    // a rebuilt canvas keeps the view: new controls look at the origin first, which would turn the camera
    const target = this.ctl?.target.clone(), pos = this.cam.position.clone()
    const ctl = new OrbitControls(this.cam, el)
    ctl.rotateSpeed = 0.9
    ctl.minDistance = 0.03
    ctl.maxDistance = 20
    if (target) {
      ctl.target.copy(target)
      this.cam.position.copy(pos)
      ctl.update()
    }
    ctl.addEventListener('change', this.onChange)
    ctl.addEventListener('start', this.onStart)
    const lost = (e: Event) => {
      e.preventDefault()
      if (this.dead || el !== this.gl.domElement) return
      if (!this.budget.allow()) return this.ev.onContext('stopped')
      this.ev.onContext('restoring')
      this.cancelRestore()
      this.cancelRestore = whenVisible(() => {
        this.unmount()
        this.mount()
        this.setTool(this.tool)
        this.resize()
        this.ev.onContext('ok')
      })
    }
    el.addEventListener('webglcontextlost', lost)
    const offPointer = this.bindPointer(el)
    this.gl = gl
    this.ctl = ctl
    this.unbind = () => {
      offPointer()
      el.removeEventListener('webglcontextlost', lost)
      ctl.removeEventListener('change', this.onChange)
      ctl.removeEventListener('start', this.onStart)
      ctl.dispose()
      gl.dispose()
      el.remove()
    }
  }

  private unmount() {
    cancelAnimationFrame(this.queued)
    this.queued = 0
    this.unbind()
  }

  dispose() {
    this.dead = true
    this.cancelRestore()
    clearTimeout(this.rest)
    cancelAnimationFrame(this.anim)
    this.ro.disconnect()
    for (const b of this.bones.values()) {
      b.first.geometry.dispose()
      b.full?.geometry.dispose()
    }
    for (const l of this.strokes.values()) l.geometry.dispose()
    for (const m of [this.bone, this.hot, this.ink]) m.dispose()
    this.unmount()
  }

  private resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight
    if (!w || !h) return
    this.gl.setSize(w, h, false)
    this.cam.aspect = w / h
    this.cam.updateProjectionMatrix()
    this.draw()
  }

  // ------------------------------------------------------------ bones
  /** Add the model. The first call shows it; a second call adds the full-detail copy of the same bones. */
  addModel(root: THREE.Object3D, ids: Set<string>): void {
    root.updateMatrixWorld(true)
    root.traverse((o) => {
      const src = o as THREE.Mesh
      if (!src.isMesh) return
      const id = [src.name, src.parent?.name, src.geometry.name].find((n) => n && ids.has(n))
      if (!id) return
      const geom = src.geometry
      if (!geom.attributes.normal) geom.computeVertexNormals()
      const m = new THREE.Mesh(geom, id === this.picked ? this.hot : this.bone)
      m.matrixAutoUpdate = false
      m.matrix.copy(src.matrixWorld)
      m.userData.id = id
      this.scene.add(m)
      m.updateMatrixWorld(true)
      const have = this.bones.get(id)
      if (have) {
        if (have.full) this.scene.remove(m)
        else have.full = m
      } else this.bones.set(id, { first: m, full: null, on: true, box: new THREE.Box3().setFromObject(m) })
    })
    this.draw()
  }

  get boneIds(): string[] {
    return [...this.bones.keys()]
  }

  triangles(): number {
    let n = 0
    for (const b of this.bones.values()) n += ((b.full ?? b.first).geometry.index?.count ?? 0) / 3
    return Math.round(n)
  }

  show(ids: string[]) {
    const on = new Set(ids)
    for (const [id, b] of this.bones) b.on = on.has(id)
    this.draw()
  }

  setPicked(id: string | null) {
    this.picked = id
    for (const [k, b] of this.bones) for (const m of [b.first, b.full]) if (m) m.material = k === id ? this.hot : this.bone
    this.draw()
  }

  /** Move the camera so these bones fill the stage; `look` keeps the current direction when absent. */
  frame(ids: string[], pad: number, look?: Look, animate = true) {
    const box = new THREE.Box3()
    for (const id of ids) {
      const b = this.bones.get(id)
      if (b) box.union(b.box)
    }
    if (box.isEmpty()) return
    const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3()).multiplyScalar(pad)
    const d = look ? new THREE.Vector3(...DIR[look]) : this.cam.position.clone().sub(this.ctl.target).normalize()
    const wide = Math.abs(d.x) * s.z + Math.abs(d.z) * s.x + Math.abs(d.y) * s.x
    const tall = Math.max(s.y, Math.abs(d.y) * s.z)
    const t = Math.tan((this.cam.fov * Math.PI) / 360)
    // leave room for the part buttons above and the tools below
    const room = Math.max(0.5, 1 - 170 / Math.max(300, this.host.clientHeight))
    const r = Math.max(tall / 2 / t / room, wide / 2 / t / this.cam.aspect / 0.9) + Math.max(s.x, s.z) / 2
    this.cam.near = r / 50
    this.cam.far = r * 8
    this.cam.updateProjectionMatrix()
    cancelAnimationFrame(this.anim)
    const goal = c.clone().addScaledVector(d, r)
    if (look) this.cam.up.set(0, 1, 0)
    if (!animate || this.reducedMotion) {
      this.ctl.target.copy(c)
      this.cam.position.copy(goal)
      this.ctl.update()
      this.draw()
      return
    }
    const from = this.ctl.target.clone(), arm = this.cam.position.clone().sub(from), len = arm.length()
    arm.normalize()
    const q = new THREE.Quaternion().setFromUnitVectors(arm, d), qk = new THREE.Quaternion(), t0 = performance.now()
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / 350), e = 1 - (1 - k) ** 3
      this.ctl.target.lerpVectors(from, c, e)
      this.cam.position.copy(arm).applyQuaternion(qk.identity().slerp(q, e)).multiplyScalar(len + (r - len) * e).add(this.ctl.target)
      this.ctl.update()
      this.draw()
      if (k < 1) this.anim = requestAnimationFrame(step)
    }
    step()
  }

  /** Keyboard: turn by degrees, zoom by a factor. */
  nudge(yaw: number, pitch: number, zoom = 1) {
    const s = new THREE.Spherical().setFromVector3(this.cam.position.clone().sub(this.ctl.target))
    s.theta += (yaw * Math.PI) / 180
    s.phi += (pitch * Math.PI) / 180
    s.radius *= zoom
    s.makeSafe()
    this.cam.position.setFromSpherical(s).add(this.ctl.target)
    this.ctl.update()
    this.draw()
  }

  // ------------------------------------------------------------ points and drawings
  setPoint(id: number, p: [number, number, number], n: [number, number, number]) {
    this.points.set(id, { p: new THREE.Vector3(...p), n: new THREE.Vector3(...n) })
    this.draw()
  }

  removePoint(id: number) {
    this.points.delete(id)
    this.draw()
  }

  removeStroke(id: number) {
    const l = this.strokes.get(id)
    if (!l) return
    this.scene.remove(l)
    l.geometry.dispose()
    this.strokes.delete(id)
    this.draw()
  }

  setTool(t: Tool) {
    this.tool = t
    // drawing uses one finger; two fingers still move and zoom
    this.ctl.enableRotate = t !== 'draw'
  }

  // ------------------------------------------------------------ frames
  private onStart = () => {
    cancelAnimationFrame(this.anim)
    this.ev.onTurn()
  }

  private onChange = () => {
    this.moving = true
    clearTimeout(this.rest)
    this.rest = window.setTimeout(() => {
      this.moving = false
      this.lastFrame = 0
      this.draw()
    }, 140)
    this.draw()
  }

  draw() {
    if (!this.queued && !this.dead) this.queued = requestAnimationFrame((t) => this.render(t))
  }

  private render(t: number) {
    this.queued = 0
    // a device that cannot keep up with the full model while it moves gets the light one until it rests
    if (this.moving && !this.slow && this.lastFrame) {
      const dt = Math.min(200, t - this.lastFrame)
      this.frameMs = this.frameMs ? this.frameMs * 0.8 + dt * 0.2 : dt
      if (this.frameMs > SLOW_FRAME_MS) this.slow = true
    }
    this.lastFrame = this.moving ? t : 0
    const full = !(this.moving && this.slow)
    for (const b of this.bones.values()) {
      const f = b.on && full && !!b.full
      if (b.full) b.full.visible = f
      b.first.visible = b.on && !f
    }
    this.gl.render(this.scene, this.cam)
    this.report()
  }

  private report() {
    const w = this.host.clientWidth, h = this.host.clientHeight, v = new THREE.Vector3()
    const pins: PinAt[] = []
    for (const [id, a] of this.points) {
      v.copy(a.p).project(this.cam)
      pins.push({ id, x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, behind: a.n.dot(v.copy(this.cam.position).sub(a.p)) <= 0 })
    }
    const s = v.set(1, 0, 0).applyQuaternion(this.cam.quaternion).x
    this.ev.onFrame(pins, { left: s > 0.5 ? 'Right' : s < -0.5 ? 'Left' : '', right: s > 0.5 ? 'Left' : s < -0.5 ? 'Right' : '' })
  }

  // ------------------------------------------------------------ touch and mouse
  private hit(e: { clientX: number; clientY: number }): THREE.Intersection | undefined {
    const r = this.gl.domElement.getBoundingClientRect()
    this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), this.cam)
    // the light copies answer taps, so a tap is quick at any detail level (visibility does not affect a ray test)
    return this.ray.intersectObjects([...this.bones.values()].filter((b) => b.on).map((b) => b.first), false)[0]
  }

  private bindPointer(cv: HTMLCanvasElement): () => void {
    const touches = new Set<number>()
    let down: { x: number; y: number } | null = null
    let stroke: { pts: THREE.Vector3[]; line: Line2 | null } | null = null
    const dropStroke = () => {
      if (stroke?.line) {
        this.scene.remove(stroke.line)
        stroke.line.geometry.dispose()
        this.draw()
      }
      stroke = null
    }
    const onDown = (e: PointerEvent) => {
      if (e.isPrimary) touches.clear()
      touches.add(e.pointerId)
      if (touches.size > 1) {
        dropStroke()
        down = null
        return
      }
      down = { x: e.clientX, y: e.clientY }
      if (this.tool === 'draw') stroke = { pts: [], line: null }
    }
    const onMove = (e: PointerEvent) => {
      if (!stroke || touches.size !== 1) return
      const h = this.hit(e)
      if (!h) return
      const p = h.point.clone().addScaledVector(this.ray.ray.direction, -0.0015), l = stroke.pts
      if (l.length && l[l.length - 1].distanceTo(p) < 0.0008) return
      l.push(p)
      if (l.length < 2) return
      if (stroke.line) {
        this.scene.remove(stroke.line)
        stroke.line.geometry.dispose()
      }
      stroke.line = new Line2(new LineGeometry().setPositions(l.flatMap((q) => q.toArray())), this.ink)
      this.scene.add(stroke.line)
      this.draw()
    }
    const onUp = (e: PointerEvent) => {
      touches.delete(e.pointerId)
      const at = down
      down = null
      if (stroke) {
        if (stroke.line) {
          const id = this.nextStroke++
          this.strokes.set(id, stroke.line)
          this.ev.onStroke(id)
        }
        stroke = null
        return
      }
      if (!at || e.type === 'pointercancel' || Math.hypot(e.clientX - at.x, e.clientY - at.y) > 8) return
      const h = this.hit(e)
      if (this.tool === 'mark') {
        if (!h?.face) return
        const n = h.face.normal.clone().transformDirection(h.object.matrixWorld)
        this.ev.onMark(h.object.userData.id, h.point.toArray() as [number, number, number], n.toArray() as [number, number, number])
      } else if (this.tool === 'turn') this.ev.onPick(h ? h.object.userData.id : null)
    }
    cv.addEventListener('pointerdown', onDown)
    cv.addEventListener('pointermove', onMove)
    cv.addEventListener('pointerup', onUp)
    cv.addEventListener('pointercancel', onUp)
    return () => {
      cv.removeEventListener('pointerdown', onDown)
      cv.removeEventListener('pointermove', onMove)
      cv.removeEventListener('pointerup', onUp)
      cv.removeEventListener('pointercancel', onUp)
    }
  }
}
