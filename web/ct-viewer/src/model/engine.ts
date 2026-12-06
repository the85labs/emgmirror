// Rendering engine for the 3D model view.
//
// Frame:
//  1. opaque pass into a multisampled HDR target: opaque structures, then for
//     each cut structure a stencil pair (back +1 / front -1) and its cap
//  2. GTAO (ambient occlusion) from that depth buffer, multiplied in place
//  3. CT slice on the cut faces (blended, behind the caps)
//  4. depth peeling of translucent structures (N layers), composited back to front
//  5. tone mapping + background to the screen
import * as THREE from 'three'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { Structure } from '../lib/manifest'
import type { VolumeResult } from '../lib/volume'
import {
  capMaterial,
  ctPlaneMaterial,
  defaultOpacity,
  makeCTUniforms,
  makePeelable,
  pickMaterial,
  stencilMaterial,
  surfaceMaterial,
  type PeelUniforms,
} from './materials'

export interface ClipRegion {
  /** orthonormal basis (columns u, v, w) of the region */
  basis: THREE.Matrix4
  /** min / max along u, v, w in metres */
  min: THREE.Vector3
  max: THREE.Vector3
}

interface Item {
  s: Structure
  index: number
  mesh: THREE.Mesh
  surface: THREE.MeshPhysicalMaterial
  peel: THREE.MeshPhysicalMaterial
  pick: THREE.ShaderMaterial
  pickMesh: THREE.Mesh
  back: THREE.Mesh
  front: THREE.Mesh
  cap: THREE.Mesh
  box: THREE.Box3
  origIndex: THREE.BufferAttribute
  visible: boolean
  opacity: number
}

export interface EngineQuality {
  samples: number
  peelLayers: number
  aoScale: number
}

const FAR = 1e3

/** ANN-67 X5: an X-ray image placed on the reference skeleton (see ModelEngine.setXrayPlane). */
export interface XrayPlaneSpec {
  texture: THREE.Texture
  center: THREE.Vector3
  /** unit vector: image left -> right */
  uAxis: THREE.Vector3
  /** unit vector: image bottom -> top */
  vAxis: THREE.Vector3
  width: number
  height: number
  mirrored: boolean
  opacity: number
  /** CSS-filter semantics: brightness multiplies, contrast scales around mid-grey */
  brightness: number
  contrast: number
}

/**
 * The output pass tone-maps (ACES) and sRGB-encodes everything in the main target. An X-ray must reach the screen
 * with its own grey values, so the plane writes the INVERSE of that curve: after the output pass, a texel of
 * value g is displayed as g (contrast/brightness aside). Premultiplied alpha, as the peel composite expects.
 */
function xrayPlaneMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      tImage: { value: null },
      uMirror: { value: 0 },
      uOpacity: { value: 1 },
      uBrightness: { value: 1 },
      uContrast: { value: 1 },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
uniform sampler2D tImage; uniform float uMirror; uniform float uOpacity; uniform float uBrightness; uniform float uContrast;
varying vec2 vUv;
float toLinear(float c){ return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4); }
float invAces(float y){
  y = clamp(y, 0.0, 0.999);
  float a = 2.51 - 2.43 * y, b = 0.03 - 0.59 * y, c = -0.14 * y;
  return (-b + sqrt(max(b * b - 4.0 * a * c, 0.0))) / (2.0 * a);
}
void main(){
  if (!gl_FrontFacing) { gl_FragColor = vec4(vec3(0.03, 0.04, 0.06) * uOpacity, uOpacity); return; }
  vec2 uv = vec2(uMirror > 0.5 ? 1.0 - vUv.x : vUv.x, vUv.y);
  float g = texture2D(tImage, uv).r;
  g = clamp((g * uBrightness - 0.5) * uContrast + 0.5, 0.0, 1.0);
  float x = invAces(toLinear(g)) / 0.85;
  gl_FragColor = vec4(vec3(x) * uOpacity, uOpacity);
}`,
    side: THREE.DoubleSide,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  })
}

export class ModelEngine {
  readonly renderer: THREE.WebGLRenderer
  readonly camera: THREE.PerspectiveCamera
  readonly planes: THREE.Plane[] = Array.from({ length: 6 }, () => new THREE.Plane(new THREE.Vector3(1, 0, 0), FAR))
  items: Item[] = []
  bounds = new THREE.Box3()
  quality: EngineQuality
  background: [THREE.Color, THREE.Color] = [new THREE.Color('#eef0f3'), new THREE.Color('#d9dde3')]

  private opaqueScene = new THREE.Scene()
  private transScene = new THREE.Scene()
  private pickScene = new THREE.Scene()
  private keyLights: THREE.DirectionalLight[] = []
  private rimLights: THREE.DirectionalLight[] = []
  private fillLights: THREE.DirectionalLight[] = []
  private ct = makeCTUniforms()
  private ctPlane: THREE.Mesh
  private capGeom = new THREE.BoxGeometry(1, 1, 1)
  private capBoxMatrix = new THREE.Matrix4()
  private clip: ClipRegion | null = null
  private ctOpacity = 0.92
  private rtMain!: THREE.WebGLRenderTarget
  private rtPeel: THREE.WebGLRenderTarget[] = []
  private rtPick = new THREE.WebGLRenderTarget(1, 1)
  private gtao!: GTAOPass
  private quad = new FullScreenQuad()
  private compositeMat: THREE.ShaderMaterial
  private outputMat: THREE.ShaderMaterial
  private peelU: PeelUniforms = {
    uPrevDepth: { value: null },
    uOpaqueDepth: { value: null },
    uPeelLayer: { value: 0 },
    uResolution: { value: new THREE.Vector2(1, 1) },
  }
  private size = new THREE.Vector2(1, 1)
  // linked-position marker (ANN-28): drawn last, on top of everything, so it stays visible inside bone
  private markerScene = new THREE.Scene()
  private marker: THREE.Group | null = null
  private pmrem: THREE.PMREMGenerator
  private envTex: THREE.Texture
  selected = -1
  hovered = -1
  isolated = -1
  aoEnabled = true
  // ANN-67 X5 (additive, off by default): accented region bones and the X-ray image plane
  regionSet: Set<number> = new Set()
  readonly regionAccent = new THREE.Color('#ff7a1a')
  /** ANN-67 C7 fallback: dim with plain alpha blending (no depth peeling, no AO) on weak devices. Default off. */
  private alphaDimming = false
  private xrayScene = new THREE.Scene()
  private xrayMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null

  constructor(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, quality: EngineQuality) {
    this.renderer = renderer
    this.camera = camera
    this.quality = quality
    renderer.localClippingEnabled = true
    renderer.autoClear = false

    this.pmrem = new THREE.PMREMGenerator(renderer)
    this.envTex = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    for (const sc of [this.opaqueScene, this.transScene]) {
      sc.environment = this.envTex
      sc.environmentIntensity = 0.75
      const key = new THREE.DirectionalLight(0xffffff, 1.6)
      sc.add(key)
      sc.add(key.target)
      this.keyLights.push(key)
      // rim light from behind the subject: separates anatomy from the dark stage
      const rim = new THREE.DirectionalLight(0xcfe0ff, 1.35)
      sc.add(rim)
      sc.add(rim.target)
      this.rimLights.push(rim)
      // soft warm fill from the lower right
      const fill = new THREE.DirectionalLight(0xffe9d6, 0.45)
      sc.add(fill)
      sc.add(fill.target)
      this.fillLights.push(fill)
      sc.add(new THREE.HemisphereLight(0xf4f1ea, 0x3a3530, 0.3))
    }

    this.ctPlane = new THREE.Mesh(this.capGeom, ctPlaneMaterial(this.ct))
    this.ctPlane.matrixAutoUpdate = false
    this.ctPlane.frustumCulled = false

    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: { tLayer: { value: null } },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `uniform sampler2D tLayer; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tLayer, vUv); }`,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    })
    this.outputMat = new THREE.ShaderMaterial({
      uniforms: {
        tColor: { value: null },
        uTop: { value: this.background[0] },
        uBottom: { value: this.background[1] },
        uExposure: { value: 1.0 },
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `
uniform sampler2D tColor; uniform vec3 uTop; uniform vec3 uBottom; uniform float uExposure;
varying vec2 vUv;
vec3 aces(vec3 x){ x *= uExposure * 0.85; return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14), 0.0, 1.0); }
vec3 toSRGB(vec3 c){ return mix(c * 12.92, 1.055 * pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c)); }
void main(){
  vec4 c = texture2D(tColor, vUv);
  // studio stage: a soft radial glow behind the subject, falling off to the edges
  float d = distance(vUv * vec2(1.0, 0.85), vec2(0.5, 0.5));
  vec3 bg = mix(uTop, uBottom, smoothstep(0.05, 0.75, d));
  vec3 fg = toSRGB(aces(c.rgb / max(c.a, 1e-4)));
  gl_FragColor = vec4(mix(bg, fg, clamp(c.a, 0.0, 1.0)), 1.0);
}`,
      depthTest: false,
      depthWrite: false,
    })
    this.allocate(1, 1)
  }

  // ------------------------------------------------------------ resources
  private allocate(w: number, h: number) {
    this.rtMain?.dispose()
    this.rtPeel.forEach((r) => r.dispose())
    const depth = new THREE.DepthTexture(w, h)
    depth.format = THREE.DepthStencilFormat
    depth.type = THREE.UnsignedInt248Type
    this.rtMain = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: this.quality.samples,
      stencilBuffer: true,
      depthTexture: depth,
    })
    this.rtPeel = []
    for (let i = 0; i < this.quality.peelLayers; i++) {
      const d = new THREE.DepthTexture(w, h)
      d.type = THREE.UnsignedIntType
      this.rtPeel.push(new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthTexture: d }))
    }
    if (!this.gtao) {
      this.gtao = new GTAOPass(this.opaqueScene, this.camera, w, h, { depthTexture: depth })
      this.gtao.output = GTAOPass.OUTPUT.Off
      this.gtao.blendIntensity = 1
      this.gtao.updateGtaoMaterial({ radius: 0.012, distanceExponent: 1.4, thickness: 1.2, scale: 1.1, samples: 12 })
      this.gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 })
    } else {
      this.gtao.setGBuffer(depth)
    }
    const s = this.quality.aoScale
    this.gtao.setSize(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)))
    this.peelU.uOpaqueDepth.value = depth
    this.peelU.uResolution.value.set(w, h)
  }

  setSize(w: number, h: number) {
    if (w === this.size.x && h === this.size.y) return
    this.size.set(w, h)
    this.allocate(w, h)
  }

  setTheme(dark: boolean) {
    // The 3D stage is a dark studio in both themes (anatomy reads best on deep navy);
    // light theme gets a slightly lifted stage so it does not feel like a hole in the page.
    if (dark) {
      this.background[0].set('#1d3150')
      this.background[1].set('#04070c')
    } else {
      this.background[0].set('#2a4468')
      this.background[1].set('#0b1220')
    }
  }

  // ------------------------------------------------------------ content
  setStructures(root: THREE.Object3D, structures: Structure[]) {
    root.updateMatrixWorld(true)
    const byName = new Map<string, THREE.Mesh>()
    root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        const m = o as THREE.Mesh
        // glTF names may be on the mesh or its parent node
        const key = [m.name, m.parent?.name, (m.geometry as THREE.BufferGeometry).name].find(
          (k) => k && structures.some((s) => s.id === k),
        )
        if (key && !byName.has(key)) byName.set(key, m)
      }
    })
    this.items = []
    this.bounds.makeEmpty()
    structures.forEach((s, index) => {
      const src = byName.get(s.id)
      if (!src) return
      const geom = src.geometry as THREE.BufferGeometry
      if (!geom.attributes.normal) geom.computeVertexNormals()
      if (!geom.index) {
        const n = geom.attributes.position.count
        geom.setIndex(new THREE.BufferAttribute(Uint32Array.from({ length: n }, (_, i) => i), 1))
      }
      const origIndex = (geom.index as THREE.BufferAttribute).clone()
      geom.computeBoundingBox()
      geom.computeBoundingSphere()
      const surface = surfaceMaterial(s.material, s.rgb)
      surface.clippingPlanes = this.planes
      const peel = surface.clone()
      peel.clippingPlanes = this.planes
      makePeelable(peel, this.peelU)
      const mesh = new THREE.Mesh(geom, surface)
      mesh.matrixAutoUpdate = false
      mesh.matrix.copy(src.matrixWorld)
      mesh.matrixWorld.copy(src.matrixWorld)
      mesh.userData.index = index
      const back = new THREE.Mesh(geom, stencilMaterial(THREE.BackSide, this.planes))
      const front = new THREE.Mesh(geom, stencilMaterial(THREE.FrontSide, this.planes))
      const pick = pickMaterial(index, this.planes)
      const pickMesh = new THREE.Mesh(geom, pick)
      for (const m of [back, front, pickMesh]) {
        m.matrixAutoUpdate = false
        m.matrix.copy(mesh.matrix)
        m.matrixWorld.copy(mesh.matrixWorld)
      }
      const cap = new THREE.Mesh(this.capGeom, capMaterial(s.rgb, this.ct))
      cap.matrixAutoUpdate = false
      cap.frustumCulled = false
      const box = geom.boundingBox!.clone().applyMatrix4(mesh.matrixWorld)
      this.bounds.union(box)
      this.items.push({
        s,
        index,
        mesh,
        surface,
        peel,
        pick,
        pickMesh,
        back,
        front,
        cap,
        box,
        origIndex,
        visible: true,
        opacity: defaultOpacity(s.material, s.id),
      })
    })
    this.rebuild()
  }

  setVolume(v: VolumeResult, lpsToGltf: number[][]) {
    const tex = new THREE.Data3DTexture(v.half, v.dims[0], v.dims[1], v.dims[2])
    tex.format = THREE.RedFormat
    tex.type = THREE.HalfFloatType
    tex.minFilter = THREE.LinearFilter
    tex.magFilter = THREE.LinearFilter
    tex.unpackAlignment = 1
    tex.needsUpdate = true
    this.ct.uVolume.value?.dispose()
    this.ct.uVolume.value = tex
    // world (glTF m) -> LPS mm -> RAS mm -> voxel -> texture coordinate
    const L = new THREE.Matrix4().set(...(lpsToGltf.flat() as [
      number, number, number, number, number, number, number, number,
      number, number, number, number, number, number, number, number,
    ]))
    const rasToLps = new THREE.Matrix4().makeScale(-1, -1, 1)
    const A = new THREE.Matrix4().set(...(v.affine.flat() as [
      number, number, number, number, number, number, number, number,
      number, number, number, number, number, number, number, number,
    ]))
    const voxToWorld = L.clone().multiply(rasToLps).multiply(A)
    const worldToVox = voxToWorld.clone().invert()
    const voxToTex = new THREE.Matrix4()
      .makeScale(1 / v.dims[0], 1 / v.dims[1], 1 / v.dims[2])
      .multiply(new THREE.Matrix4().makeTranslation(0.5, 0.5, 0.5))
    this.ct.uWorldToTex.value.copy(voxToTex.multiply(worldToVox))
    this.ct.uHasVolume.value = 1
  }

  /** Show the linked-position marker at a glTF point (metres), or hide it with null. */
  setMarker(p: THREE.Vector3 | null) {
    if (!p) {
      if (this.marker) this.marker.visible = false
      return
    }
    if (!this.marker) {
      const geom = new THREE.SphereGeometry(1, 24, 16)
      const core = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ color: 0x19d3ff, depthTest: false, depthWrite: false }))
      const rim = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ color: 0x0b1a24, side: THREE.BackSide, depthTest: false, depthWrite: false }))
      rim.scale.setScalar(1.35)
      rim.renderOrder = 0
      core.renderOrder = 1
      this.marker = new THREE.Group()
      this.marker.add(rim, core)
      this.marker.name = 'linked-position-marker'
      this.markerScene.add(this.marker)
    }
    const diag = this.bounds.isEmpty() ? 0.3 : this.bounds.getSize(new THREE.Vector3()).length()
    this.marker.scale.setScalar(THREE.MathUtils.clamp(diag * 0.006, 0.0015, 0.008))
    this.marker.position.copy(p)
    this.marker.visible = true
    this.marker.updateMatrixWorld(true)
  }

  setWindow(centre: number, width: number) {
    this.ct.uWindow.value.set(centre, width)
  }

  setCTOpacity(a: number) {
    this.ctOpacity = a
    const m = this.ctPlane.material as THREE.ShaderMaterial
    m.uniforms.uOpacity.value = a
    // a mostly see-through slice should not hide what lies behind it
    m.depthWrite = a >= 0.6
  }

  /**
   * Compile every shader variant before the first frame, using
   * KHR_parallel_shader_compile where available, so the main thread does not
   * stall on program links.
   */
  async warmUp(): Promise<void> {
    const r = this.renderer
    const tiny = new THREE.BufferGeometry()
    tiny.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1e-6, 0, 0, 0, 1e-6, 0], 3))
    tiny.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3))
    const seen = new Set<string>()
    const opaque: THREE.Mesh[] = []
    const trans: THREE.Mesh[] = []
    for (const it of this.items) {
      if (seen.has(it.s.material)) continue
      seen.add(it.s.material)
      opaque.push(new THREE.Mesh(tiny, it.surface))
      trans.push(new THREE.Mesh(tiny, it.peel))
    }
    const first = this.items[0]
    if (first) opaque.push(new THREE.Mesh(tiny, first.back.material), new THREE.Mesh(tiny, first.front.material), new THREE.Mesh(tiny, first.cap.material))
    opaque.push(new THREE.Mesh(tiny, this.ctPlane.material))
    for (const m of [...opaque, ...trans]) m.frustumCulled = false
    this.opaqueScene.add(...opaque)
    this.transScene.add(...trans)
    if (first) this.pickScene.add(new THREE.Mesh(tiny, first.pick))
    try {
      await Promise.all([
        r.compileAsync(this.opaqueScene, this.camera),
        r.compileAsync(this.transScene, this.camera),
        r.compileAsync(this.pickScene, this.camera),
      ])
    } finally {
      this.opaqueScene.remove(...opaque)
      this.transScene.remove(...trans)
      this.pickScene.clear()
      this.rebuild()
    }
  }

  // ------------------------------------------------------------ state
  setVisible(index: number, visible: boolean) {
    const it = this.items.find((i) => i.index === index)
    if (it) it.visible = visible
    this.rebuild()
  }

  setOpacity(index: number, opacity: number) {
    const it = this.items.find((i) => i.index === index)
    if (it) it.opacity = opacity
    this.rebuild()
  }

  setClip(region: ClipRegion | null) {
    this.clip = region
    if (!region) {
      for (const p of this.planes) p.set(new THREE.Vector3(1, 0, 0), FAR)
    } else {
      const u = new THREE.Vector3(), v = new THREE.Vector3(), w = new THREE.Vector3()
      region.basis.extractBasis(u, v, w)
      const axes = [u, v, w]
      const mn = region.min.toArray(), mx = region.max.toArray()
      axes.forEach((a, k) => {
        // keep p·a >= min  and  p·a <= max
        this.planes[2 * k].set(a.clone(), -mn[k])
        this.planes[2 * k + 1].set(a.clone().negate(), mx[k])
      })
      const c = region.min.clone().add(region.max).multiplyScalar(0.5)
      const sz = region.max.clone().sub(region.min)
      const t = new THREE.Vector3().addScaledVector(u, c.x).addScaledVector(v, c.y).addScaledVector(w, c.z)
      this.capBoxMatrix.copy(region.basis).setPosition(t).multiply(new THREE.Matrix4().makeScale(sz.x, sz.y, sz.z))
      this.ctPlane.matrix.copy(this.capBoxMatrix)
      this.ctPlane.matrixWorld.copy(this.capBoxMatrix)
    }
    this.rebuild()
  }

  /** A structure is cut when its box straddles the region boundary. */
  private isCut(it: Item): boolean {
    if (!this.clip) return false
    const corners: THREE.Vector3[] = []
    const b = it.box
    for (let i = 0; i < 8; i++)
      corners.push(new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z))
    let anyOut = false
    for (const p of this.planes) {
      let neg = 0
      for (const c of corners) if (p.distanceToPoint(c) < 0) neg++
      if (neg === 8) return false // fully clipped
      if (neg > 0) anyOut = true
    }
    return anyOut
  }

  effectiveOpacity(it: Item): number {
    if (this.isolated >= 0 && it.index !== this.isolated) return Math.min(it.opacity, 0.07)
    return it.opacity
  }

  rebuild() {
    for (const sc of [this.opaqueScene, this.transScene]) {
      for (const c of [...sc.children]) if (!(c as THREE.Light).isLight && !(c as THREE.Object3D).userData.keep) sc.remove(c)
    }
    this.pickScene.clear()
    // note: every mesh keeps its own .matrix (scene updates recompute matrixWorld from it)
    let order = 1
    for (const it of this.items) {
      if (!it.visible) continue
      const op = this.effectiveOpacity(it)
      if (op <= 0.001) continue
      const highlight = it.index === this.selected || it.index === this.hovered
      const accent = this.regionSet.has(it.index)
      for (const m of [it.surface, it.peel]) {
        if (accent) {
          // ANN-67: region bones in the accent colour (base colour kept so it can be restored)
          m.userData.baseColor ??= m.color.clone()
          m.color.copy(this.regionAccent)
          m.emissive.copy(this.regionAccent).multiplyScalar(0.35)
          continue
        }
        if (m.userData.baseColor) {
          m.color.copy(m.userData.baseColor as THREE.Color)
          delete m.userData.baseColor
        }
        m.emissive.setRGB(highlight ? 0.08 : 0, highlight ? 0.07 : 0, highlight ? 0.04 : 0)
      }
      if (op >= 0.999) {
        if (it.surface.transparent) {
          it.surface.transparent = false
          it.surface.depthWrite = true
          it.surface.opacity = 1
        }
        it.mesh.material = it.surface
        it.mesh.renderOrder = 0
        this.opaqueScene.add(it.mesh)
      } else if (this.alphaDimming) {
        // one cheap pass: alpha-blended, back to front by the renderer's own sort; no peel layers
        it.surface.transparent = true
        it.surface.depthWrite = false
        it.surface.opacity = op
        it.mesh.material = it.surface
        it.mesh.renderOrder = 1
        this.opaqueScene.add(it.mesh)
      } else {
        it.peel.opacity = op
        it.peel.transparent = false
        it.mesh.material = it.peel
        this.transScene.add(it.mesh)
      }
      if (op > 0.05) this.pickScene.add(it.pickMesh)
      if (this.clip && op > 0.05 && this.isCut(it)) {
        it.back.renderOrder = 1000 + order++
        it.front.renderOrder = 1000 + order++
        it.cap.renderOrder = 1000 + order++
        it.cap.matrix.copy(this.capBoxMatrix)
        it.cap.matrixWorld.copy(this.capBoxMatrix)
        this.opaqueScene.add(it.back, it.front, it.cap)
      }
    }
  }

  // ------------------------------------------------------------ frame
  render() {
    const r = this.renderer
    const cam = this.camera
    cam.updateMatrixWorld()
    // headlight from upper left of the viewer
    for (const k of this.keyLights) {
      k.position.copy(cam.position).add(new THREE.Vector3(-0.6, 0.8, 0.2).applyQuaternion(cam.quaternion).multiplyScalar(2))
      k.target.position.copy(this.bounds.getCenter(new THREE.Vector3()))
      k.target.updateMatrixWorld()
    }
    const centre = this.bounds.getCenter(new THREE.Vector3())
    const reach = Math.max(0.1, this.bounds.getSize(new THREE.Vector3()).length())
    for (const k of this.rimLights) {
      k.position.copy(centre).add(new THREE.Vector3(0.35, 0.55, -1).applyQuaternion(cam.quaternion).multiplyScalar(reach))
      k.target.position.copy(centre)
      k.target.updateMatrixWorld()
    }
    for (const k of this.fillLights) {
      k.position.copy(centre).add(new THREE.Vector3(0.8, -0.35, 0.6).applyQuaternion(cam.quaternion).multiplyScalar(reach))
      k.target.position.copy(centre)
      k.target.updateMatrixWorld()
    }

    // 1. opaque + caps
    r.setRenderTarget(this.rtMain)
    r.setClearColor(0x000000, 0)
    r.clear(true, true, true)
    r.render(this.opaqueScene, cam)

    // 2. ambient occlusion
    if (this.aoEnabled) {
      this.gtao.render(r, null as unknown as THREE.WebGLRenderTarget, this.rtMain, 0, false)
      this.quad.material = this.gtao.blendMaterial
      this.gtao.blendMaterial.uniforms.intensity.value = 1
      this.gtao.blendMaterial.uniforms.tDiffuse.value = this.gtao.pdRenderTarget.texture
      r.setRenderTarget(this.rtMain)
      this.quad.render(r)
    }

    // 3. CT slice on the cut faces
    if (this.clip && this.ct.uHasVolume.value && this.ctOpacity > 0.01) {
      r.setRenderTarget(this.rtMain)
      r.render(this.ctPlane, cam)
    }

    // 4. depth-peeled translucency
    const nTrans = this.transScene.children.filter((c) => (c as THREE.Mesh).isMesh).length
    if (nTrans > 0) {
      const layers = this.rtPeel.length
      for (let i = 0; i < layers; i++) {
        this.peelU.uPeelLayer.value = i
        this.peelU.uPrevDepth.value = i > 0 ? this.rtPeel[i - 1].depthTexture : null
        r.setRenderTarget(this.rtPeel[i])
        r.setClearColor(0x000000, 0)
        r.clear(true, true, false)
        r.render(this.transScene, cam)
      }
      r.setRenderTarget(this.rtMain)
      this.quad.material = this.compositeMat
      for (let i = layers - 1; i >= 0; i--) {
        this.compositeMat.uniforms.tLayer.value = this.rtPeel[i].texture
        this.quad.render(r)
      }
    }

    // 4b. ANN-67 X-ray image plane: depth-tested against the opaque bones, drawn over the translucent ones
    if (this.xrayMesh?.visible) {
      r.setRenderTarget(this.rtMain)
      r.render(this.xrayScene, cam)
    }

    // 5. to screen
    r.setRenderTarget(null)
    this.outputMat.uniforms.tColor.value = this.rtMain.texture
    this.quad.material = this.outputMat
    this.quad.render(r)

    // 6. linked-position marker on top
    if (this.marker?.visible) r.render(this.markerScene, cam)
  }

  /**
   * Apply erase edits: drop every triangle whose centre lies inside any erase
   * sphere (world metres). Always recomputed from the original surface, so undo
   * is exact.
   */
  setErasures(erasures: { index: number; center: THREE.Vector3; radius: number }[]) {
    const inv = new THREE.Matrix4()
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3()
    for (const it of this.items) {
      const mine = erasures.filter((e) => e.index === it.index)
      const geom = it.mesh.geometry as THREE.BufferGeometry
      if (mine.length === 0) {
        if (geom.index !== it.origIndex && geom.index?.count !== it.origIndex.count) geom.setIndex(it.origIndex.clone())
        continue
      }
      inv.copy(it.mesh.matrixWorld).invert()
      const scale = it.mesh.matrixWorld.getMaxScaleOnAxis()
      const spheres = mine.map((e) => ({ c: e.center.clone().applyMatrix4(inv), r2: (e.radius / scale) ** 2 }))
      const pos = geom.attributes.position as THREE.BufferAttribute
      const src = it.origIndex
      const keep: number[] = []
      for (let t = 0; t < src.count; t += 3) {
        const i0 = src.getX(t), i1 = src.getX(t + 1), i2 = src.getX(t + 2)
        a.fromBufferAttribute(pos, i0)
        b.fromBufferAttribute(pos, i1)
        c.fromBufferAttribute(pos, i2)
        a.add(b).add(c).multiplyScalar(1 / 3)
        if (!spheres.some((sp) => a.distanceToSquared(sp.c) <= sp.r2)) keep.push(i0, i1, i2)
      }
      geom.setIndex(new THREE.BufferAttribute(Uint32Array.from(keep), 1))
    }
  }

  /** World position on a structure's surface under a canvas pixel (honours the cut). */
  surfacePoint(index: number, x: number, y: number): THREE.Vector3 | null {
    const it = this.items.find((i) => i.index === index)
    if (!it) return null
    const ndc = new THREE.Vector2((x / this.size.x) * 2 - 1, -(y / this.size.y) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    const prevSide = (it.mesh.material as THREE.Material).side
    ;(it.mesh.material as THREE.Material).side = THREE.DoubleSide
    const hits = ray.intersectObject(it.mesh, false)
    ;(it.mesh.material as THREE.Material).side = prevSide
    const hit = hits.find((h) => this.planes.every((p) => p.distanceToPoint(h.point) >= -1e-6))
    return hit ? hit.point.clone() : null
  }

  /**
   * ANN-67: show the X-ray image on a plane (glTF metres), or remove it with null. `uAxis` is the image's
   * left-to-right direction and `vAxis` its bottom-to-top direction in world space; the front face points along
   * u × v. The back face shows a plain panel, never a mirrored image. Display edits (brightness, contrast,
   * opacity) are shader uniforms only: the image itself is never changed.
   */
  setXrayPlane(p: XrayPlaneSpec | null) {
    if (!p) {
      if (this.xrayMesh) this.xrayMesh.visible = false
      return
    }
    if (!this.xrayMesh) {
      this.xrayMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), xrayPlaneMaterial())
      this.xrayMesh.matrixAutoUpdate = false
      this.xrayMesh.frustumCulled = false
      this.xrayMesh.name = 'xray-plane'
      this.xrayScene.add(this.xrayMesh)
    }
    const n = new THREE.Vector3().crossVectors(p.uAxis, p.vAxis).normalize()
    const m = new THREE.Matrix4().makeBasis(p.uAxis.clone().multiplyScalar(p.width), p.vAxis.clone().multiplyScalar(p.height), n)
    m.setPosition(p.center)
    this.xrayMesh.matrix.copy(m)
    this.xrayMesh.matrixWorld.copy(m)
    const u = this.xrayMesh.material.uniforms
    u.tImage.value = p.texture
    u.uMirror.value = p.mirrored ? 1 : 0
    u.uOpacity.value = p.opacity
    u.uBrightness.value = p.brightness
    u.uContrast.value = p.contrast
    this.xrayMesh.visible = p.opacity > 0.001
  }

  /** ANN-67 C7: switch translucency to plain alpha blending (and drop AO) for weak devices; `false` restores peeling. */
  setAlphaDimming(on: boolean) {
    if (this.alphaDimming === on) return
    this.alphaDimming = on
    this.aoEnabled = !on
    this.rebuild()
  }

  get dimmingMode(): 'peel' | 'alpha' {
    return this.alphaDimming ? 'alpha' : 'peel'
  }

  /** GPU pick: index of the structure under a canvas pixel, or -1. */
  pick(x: number, y: number): number {
    const r = this.renderer
    const cam = this.camera
    const w = this.size.x, h = this.size.y
    cam.setViewOffset(w, h, Math.round(x), Math.round(y), 1, 1)
    r.setRenderTarget(this.rtPick)
    r.setClearColor(0x000000, 0)
    r.clear(true, true, true)
    r.render(this.pickScene, cam)
    cam.clearViewOffset()
    const px = new Uint8Array(4)
    r.readRenderTargetPixels(this.rtPick, 0, 0, 1, 1, px)
    r.setRenderTarget(null)
    const id = px[0] + (px[1] << 8)
    return id > 0 ? id - 1 : -1
  }

  dispose() {
    this.rtMain.dispose()
    this.rtPeel.forEach((p) => p.dispose())
    this.rtPick.dispose()
    this.gtao.dispose()
    this.envTex.dispose()
    this.pmrem.dispose()
    this.ct.uVolume.value?.dispose()
    if (this.xrayMesh) {
      this.xrayMesh.geometry.dispose()
      this.xrayMesh.material.dispose()
    }
    for (const it of this.items) {
      it.surface.dispose()
      it.peel.dispose()
      it.pick.dispose()
      ;(it.cap.material as THREE.Material).dispose()
      it.mesh.geometry.dispose()
    }
  }
}
