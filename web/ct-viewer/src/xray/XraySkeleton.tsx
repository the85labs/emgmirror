import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { MeshoptDecoder } from 'meshoptimizer/decoder'
import type { Side, ViewCode } from './vocab'
import { planeLayout, type PlaneLayout } from './plane'

/** The one reference skeleton every X-ray is shown on (B1): BoneHub Visible Human, already in the demo folder. */
export const REFERENCE_GLB = 'demo/whole-skeleton/combined_web.glb'

const BONE = new THREE.Color(241 / 255, 233 / 255, 214 / 255)
const ACCENT = new THREE.Color('#ff8a1e')
const DIM = 0.25
const CONTEXT = 0.45
const BG = new THREE.Color('#0b1220')
/** fraction of the view the picture is shifted right / down, away from the badge */
const OFFSET = [0.1, 0.1]

export interface SkeletonProps {
  /** accented structures (region bones for the confirmed side); empty = nothing highlighted */
  accent: string[]
  /** structures kept a little brighter for context (e.g. thoracic spine on a chest X-ray) */
  context: string[]
  /** part of a long bone to frame ("distal" / "proximal" third), by structure id */
  focus: Record<string, string>
  /** true when no region is chosen (out of MVP): the whole skeleton is shown plain, nothing dimmed */
  plain: boolean
  view: ViewCode
  side: Side | null
  /** show the X-ray as a plane on the body */
  plane: boolean
  imageUrl: string
  /** physical width / height of the image */
  aspect: number
  /** PatientOrientation row / column directions, when the file has them */
  orientation: { row: string | null; column: string | null }
  flipped: boolean
  skeletonVisible: boolean
  opacity: number
  brightness: number
  contrast: number
  labelRef: React.RefObject<HTMLDivElement | null>
  onReady: () => void
  onError: (msg: string) => void
}

let glbPromise: Promise<THREE.Group> | null = null
function loadSkeleton(): Promise<THREE.Group> {
  if (!glbPromise) {
    const loader = new GLTFLoader()
    loader.setMeshoptDecoder(MeshoptDecoder)
    glbPromise = loader.loadAsync(REFERENCE_GLB).then((g) => g.scene)
    glbPromise.catch(() => {
      glbPromise = null
    })
  }
  return glbPromise
}

const planeVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`
const planeFrag = /* glsl */ `
uniform sampler2D uTex; uniform float uOpacity; uniform float uBrightness; uniform float uContrast; uniform float uFlip;
varying vec2 vUv;
void main() {
  vec2 uv = vec2(uFlip > 0.5 ? 1.0 - vUv.x : vUv.x, vUv.y);
  vec3 c = texture2D(uTex, uv).rgb;
  c = clamp((c - 0.5) * uContrast + 0.5 + uBrightness, 0.0, 1.0);
  gl_FragColor = vec4(c, uOpacity);
}`

interface World {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  controls: OrbitControls
  meshes: Map<string, THREE.Mesh>
  boxes: Map<string, THREE.Box3>
  body: THREE.Box3
  planeMesh: THREE.Mesh
  planeMat: THREE.ShaderMaterial
  layout: PlaneLayout | null
  render: () => void
}

const v3 = (v: THREE.Vector3) => [v.x, v.y, v.z] as [number, number, number]

/** Plain three.js scene: the reference skeleton with the region accented, and the X-ray as a textured plane. */
export default function XraySkeleton(p: SkeletonProps) {
  const host = useRef<HTMLDivElement>(null)
  const world = useRef<World | null>(null)
  const props = useRef(p)
  props.current = p

  useEffect(() => {
    const el = host.current!
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    } catch (e) {
      p.onError(String((e as Error)?.message ?? e))
      return
    }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    renderer.setClearColor(BG, 1)
    renderer.domElement.setAttribute('role', 'img')
    renderer.domElement.setAttribute('aria-label', 'Reference skeleton with the X-ray region highlighted')
    renderer.domElement.dataset.testid = 'xray-canvas'
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 20)
    scene.add(new THREE.AmbientLight(0xffffff, 0.9))
    const head = new THREE.DirectionalLight(0xffffff, 1.6)
    camera.add(head)
    head.position.set(0.3, 0.5, 1)
    scene.add(camera)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = false
    const planeMat = new THREE.ShaderMaterial({
      uniforms: { uTex: { value: null }, uOpacity: { value: 1 }, uBrightness: { value: 0 }, uContrast: { value: 1 }, uFlip: { value: 0 } },
      vertexShader: planeVert,
      fragmentShader: planeFrag,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    const planeMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), planeMat)
    planeMesh.name = 'xray-plane'
    planeMesh.matrixAutoUpdate = false
    planeMesh.visible = false
    planeMesh.renderOrder = 10
    scene.add(planeMesh)

    const label = new THREE.Vector3()
    const w: World = {
      renderer,
      scene,
      camera,
      controls,
      meshes: new Map(),
      boxes: new Map(),
      body: new THREE.Box3(),
      planeMesh,
      planeMat,
      layout: null,
      render: () => {
        renderer.render(scene, camera)
        // keep the "Your X-ray (original image)." label next to the top edge of the plane
        const lab = props.current.labelRef.current
        if (lab) {
          const l = w.layout
          if (!l || !planeMesh.visible) lab.classList.remove('on')
          else {
            label.set(...l.labelAnchor).project(camera)
            const r = renderer.domElement.getBoundingClientRect()
            lab.classList.toggle('on', label.z <= 1)
            lab.style.transform = `translate(${((label.x + 1) / 2) * r.width}px, ${((1 - label.y) / 2) * r.height}px) translate(-50%, -100%)`
          }
        }
      },
    }
    world.current = w
    controls.addEventListener('change', w.render)

    const resize = () => {
      const width = Math.max(1, el.clientWidth)
      const height = Math.max(1, el.clientHeight)
      renderer.setSize(width, height, false)
      renderer.domElement.style.width = `${width}px`
      renderer.domElement.style.height = `${height}px`
      camera.aspect = width / height
      // shift the picture a little right and down: the badge sits in the top-left corner (D1). The downward shift
      // follows the shorter side, so a tall phone view is not pushed half-empty at the top (Demo 003)
      camera.setViewOffset(width, height, -OFFSET[0] * width, -OFFSET[1] * Math.min(width, height), width, height)
      camera.updateProjectionMatrix()
      w.render()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(el)
    resize()

    let cancelled = false
    const t0 = performance.now()
    loadSkeleton()
      .then((root) => {
        if (cancelled) return
        root.updateMatrixWorld(true)
        root.traverse((o) => {
          const m = o as THREE.Mesh
          if (!m.isMesh) return
          const id = m.name || m.parent?.name
          if (!id || w.meshes.has(id)) return
          const clone = new THREE.Mesh(m.geometry, new THREE.MeshStandardMaterial({ color: BONE.clone(), roughness: 0.75, metalness: 0 }))
          clone.name = id
          clone.matrixAutoUpdate = false
          clone.matrix.copy(m.matrixWorld)
          clone.matrixWorld.copy(m.matrixWorld)
          m.geometry.computeBoundingBox()
          m.geometry.computeBoundingSphere()
          if (!m.geometry.attributes.normal) m.geometry.computeVertexNormals()
          const box = m.geometry.boundingBox!.clone().applyMatrix4(m.matrixWorld)
          w.boxes.set(id, box)
          w.body.union(box)
          w.meshes.set(id, clone)
          scene.add(clone)
        })
        apply(w, props.current, true)
        // first render with the skeleton (C7 timing; the asset is usually cached after the first visit)
        ;(window as unknown as { __xrayReadyMs?: number }).__xrayReadyMs = Math.round(performance.now() - t0)
        props.current.onReady()
      })
      .catch((e) => !cancelled && props.current.onError(String(e?.message ?? e)))

    exposeTestHooks(w)
    return () => {
      cancelled = true
      ro.disconnect()
      controls.dispose()
      for (const m of w.meshes.values()) (m.material as THREE.Material).dispose()
      planeMat.uniforms.uTex.value?.dispose()
      planeMat.dispose()
      renderer.dispose()
      renderer.domElement.remove()
      world.current = null
      delete (window as unknown as { __xray?: unknown }).__xray
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // texture
  useEffect(() => {
    const w = world.current
    if (!w) return
    let live = true
    new THREE.TextureLoader().load(p.imageUrl, (tex) => {
      if (!live || !world.current) return tex.dispose()
      tex.colorSpace = THREE.NoColorSpace
      tex.anisotropy = 4
      w.planeMat.uniforms.uTex.value?.dispose()
      w.planeMat.uniforms.uTex.value = tex
      w.render()
    })
    return () => {
      live = false
    }
  }, [p.imageUrl])

  // highlight, framing and plane placement follow the confirmed choice
  const key = [p.accent.join(','), p.context.join(','), JSON.stringify(p.focus), p.plain, p.view, p.side, p.plane, p.aspect, p.orientation.row, p.orientation.column].join('|')
  useEffect(() => {
    const w = world.current
    if (w && w.meshes.size) apply(w, props.current, true)
  }, [key])

  // display-only changes keep the camera where the user left it
  useEffect(() => {
    const w = world.current
    if (w && w.meshes.size) apply(w, props.current, false)
  }, [p.flipped, p.skeletonVisible, p.opacity, p.brightness, p.contrast])

  return <div className="xs-host" ref={host} />
}

function apply(w: World, p: SkeletonProps, refit: boolean) {
  const accent = new Set(p.accent)
  const context = new Set(p.context)
  const region = new THREE.Box3()
  for (const [id, m] of w.meshes) {
    const mat = m.material as THREE.MeshStandardMaterial
    m.visible = p.skeletonVisible
    if (accent.has(id)) {
      region.union(focusBox(w.boxes.get(id)!, p.focus[id]))
      mat.color.copy(ACCENT)
      mat.emissive.copy(ACCENT).multiplyScalar(0.25)
      mat.opacity = 1
      mat.transparent = false
      mat.depthWrite = true
      m.renderOrder = 0
    } else {
      const o = p.plain ? 1 : context.has(id) ? CONTEXT : DIM
      mat.color.copy(BONE)
      mat.emissive.setRGB(0, 0, 0)
      mat.opacity = o
      mat.transparent = o < 1
      mat.depthWrite = o >= 1
      m.renderOrder = o < 1 ? 5 : 0
    }
    mat.needsUpdate = true
  }
  const u = w.planeMat.uniforms
  u.uOpacity.value = p.opacity
  u.uBrightness.value = p.brightness
  u.uContrast.value = p.contrast
  // the plane's own uv mapping already carries orientation and flip (see plane.ts); the shader flip stays off
  u.uFlip.value = 0
  w.layout = p.plane && !region.isEmpty() ? planeLayout(region, p.view, p.side, p.aspect, p.orientation, p.flipped) : null
  if (w.layout) {
    const l = w.layout
    const m = new THREE.Matrix4().makeBasis(
      new THREE.Vector3(...l.uAxis).multiplyScalar(l.width),
      new THREE.Vector3(...l.vAxis).multiplyScalar(l.height),
      new THREE.Vector3(...l.normal),
    )
    m.setPosition(new THREE.Vector3(...l.center))
    w.planeMesh.matrix.copy(m)
    w.planeMesh.matrixWorld.copy(m)
    w.planeMesh.visible = true
  } else w.planeMesh.visible = false
  if (refit) fit(w, region.isEmpty() ? w.body : region)
  w.render()
}

/** The framed part of a bone: the distal or proximal third of a long bone (anatomical pose, +Y = head), else all. */
function focusBox(b: THREE.Box3, focus: string | undefined): THREE.Box3 {
  const f = b.clone()
  const third = (b.max.y - b.min.y) / 3
  if (focus === 'distal') f.max.y = b.min.y + third
  else if (focus === 'proximal') f.min.y = b.max.y - third
  return f
}

/** Camera onto the region (and the plane): from the front, or from the plane's side for a lateral plane. */
function fit(w: World, box: THREE.Box3) {
  const all = box.clone()
  const l = w.layout
  if (l) {
    for (const su of [-0.5, 0.5])
      for (const sv of [-0.5, 0.5]) {
        all.expandByPoint(
          new THREE.Vector3(...l.center)
            .addScaledVector(new THREE.Vector3(...l.uAxis), su * l.width)
            .addScaledVector(new THREE.Vector3(...l.vAxis), sv * l.height),
        )
      }
  }
  const sphere = all.getBoundingSphere(new THREE.Sphere())
  // the plane's normal points away from the body: look at it (and the region behind it) from that side
  const dir = l ? new THREE.Vector3(...l.normal) : new THREE.Vector3(0, 0, 1)
  const cam = w.camera
  const vfov = THREE.MathUtils.degToRad(cam.fov)
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * cam.aspect)
  // the region fills about half of the smaller dimension: some context, and room for the badge in the top-left corner.
  // A portrait phone screen is narrow: a little more (60%), or a hand or wrist ends up a small patch (Demo 003)
  const dist = sphere.radius / Math.sin(Math.min(vfov, hfov) / 2) / (cam.aspect < 0.8 ? 0.6 : 0.5)
  cam.position.copy(sphere.center).addScaledVector(dir.normalize(), dist)
  cam.up.set(0, 1, 0)
  cam.near = Math.max(0.005, dist / 100)
  cam.far = dist * 10
  cam.updateProjectionMatrix()
  w.controls.target.copy(sphere.center)
  cam.lookAt(sphere.center)
  w.controls.update()
}

/** Read-only hooks for the Playwright checks (B2 pixel probe, B5 side guardrail, C1/C2/C4 plane geometry). */
function exposeTestHooks(w: World) {
  const ray = new THREE.Raycaster()
  const screenOf = (p: THREE.Vector3) => {
    const v = p.clone().project(w.camera)
    const r = w.renderer.domElement.getBoundingClientRect()
    return { x: ((v.x + 1) / 2) * r.width, y: ((1 - v.y) / 2) * r.height, inside: Math.abs(v.x) < 1 && Math.abs(v.y) < 1 && v.z < 1 }
  }
  const pixel = (x: number, y: number) => {
    w.render()
    const gl = w.renderer.getContext()
    const dpr = w.renderer.getPixelRatio()
    const out = new Uint8Array(4)
    gl.readPixels(Math.round(x * dpr), Math.round(w.renderer.domElement.height - y * dpr), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out)
    return Array.from(out)
  }
  const hooks = {
    get ready() {
      return w.meshes.size > 0
    },
    get structures() {
      return w.meshes.size
    },
    /** ids drawn in the accent colour */
    accented: () => [...w.meshes].filter(([, m]) => (m.material as THREE.MeshStandardMaterial).color.equals(ACCENT)).map(([id]) => id).sort(),
    opacityOf: (id: string) => (w.meshes.get(id)?.material as THREE.MeshStandardMaterial | undefined)?.opacity ?? null,
    centreOf: (id: string) => (w.boxes.has(id) ? v3(w.boxes.get(id)!.getCenter(new THREE.Vector3())) : null),
    bodyCentre: () => v3(w.body.getCenter(new THREE.Vector3())),
    camera: () => ({ position: v3(w.camera.position), target: v3(w.controls.target) }),
    plane: () => (w.planeMesh.visible && w.layout ? { ...w.layout } : null),
    sceneHasPlane: () => w.scene.children.some((c) => c.name === 'xray-plane' && c.visible),
    project: (p: [number, number, number]) => screenOf(new THREE.Vector3(...p)),
    /** bounding rectangle, in canvas CSS pixels, of the accented bones as seen from the camera */
    accentRect: () => {
      const pts: { x: number; y: number }[] = []
      for (const [id, m] of w.meshes) {
        if (!(m.material as THREE.MeshStandardMaterial).color.equals(ACCENT)) continue
        const b = w.boxes.get(id)!
        for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) pts.push(screenOf(new THREE.Vector3(x, y, z)))
      }
      if (!pts.length) return null
      return { left: Math.min(...pts.map((q) => q.x)), right: Math.max(...pts.map((q) => q.x)), top: Math.min(...pts.map((q) => q.y)), bottom: Math.max(...pts.map((q) => q.y)) }
    },
    /** colour of a screen pixel where `id` is the first surface hit; null when it is hidden everywhere */
    probe: (id: string) => {
      const target = w.meshes.get(id)
      if (!target) return null
      const pos = target.geometry.attributes.position as THREE.BufferAttribute
      const candidates: THREE.Vector3[] = [w.boxes.get(id)!.getCenter(new THREE.Vector3())]
      const step = Math.max(1, Math.floor(pos.count / 160))
      for (let i = 0; i < pos.count; i += step) candidates.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(target.matrixWorld))
      const objects = [...w.meshes.values()].filter((m) => m.visible)
      const rect = w.renderer.domElement.getBoundingClientRect()
      for (const c of candidates) {
        const s = screenOf(c)
        if (!s.inside) continue
        ray.setFromCamera(new THREE.Vector2((s.x / rect.width) * 2 - 1, 1 - (s.y / rect.height) * 2), w.camera)
        const hit = ray.intersectObjects(objects, false)[0]
        if (hit?.object === target) {
          const h = screenOf(hit.point)
          return { x: h.x, y: h.y, rgba: pixel(h.x, h.y) }
        }
      }
      return null
    },
    /** number of accent-coloured pixels inside a canvas rectangle (CSS px), e.g. under the badge (D1) */
    accentPixelsIn: (left: number, top: number, width: number, height: number) => {
      w.render()
      const gl = w.renderer.getContext()
      const dpr = w.renderer.getPixelRatio()
      const H = w.renderer.domElement.height
      const x0 = Math.max(0, Math.floor(left * dpr))
      const y0 = Math.max(0, Math.floor(H - (top + height) * dpr))
      const W = Math.max(1, Math.min(w.renderer.domElement.width - x0, Math.ceil(width * dpr)))
      const Hh = Math.max(1, Math.min(H - y0, Math.ceil(height * dpr)))
      const buf = new Uint8Array(W * Hh * 4)
      gl.readPixels(x0, y0, W, Hh, gl.RGBA, gl.UNSIGNED_BYTE, buf)
      let n = 0
      for (let i = 0; i < buf.length; i += 4) if (buf[i] > 150 && buf[i + 1] > 60 && buf[i + 1] < 190 && buf[i + 2] < 100 && buf[i] - buf[i + 2] > 80) n++
      return n
    },
    /** centroid (canvas CSS px) of pixels close to a colour, e.g. the red marker of a synthetic X-ray */
    centroidOf: (rgb: [number, number, number], tol = 60) => {
      w.render()
      const gl = w.renderer.getContext()
      const W = w.renderer.domElement.width
      const H = w.renderer.domElement.height
      const buf = new Uint8Array(W * H * 4)
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf)
      const dpr = w.renderer.getPixelRatio()
      let sx = 0, sy = 0, n = 0
      for (let y = 0; y < H; y += 2)
        for (let x = 0; x < W; x += 2) {
          const i = (y * W + x) * 4
          if (Math.abs(buf[i] - rgb[0]) + Math.abs(buf[i + 1] - rgb[1]) + Math.abs(buf[i + 2] - rgb[2]) < tol) {
            sx += x
            sy += H - y
            n++
          }
        }
      return n ? { x: sx / n / dpr, y: sy / n / dpr, count: n } : null
    },
  }
  ;(window as unknown as { __xray: unknown }).__xray = hooks
}
