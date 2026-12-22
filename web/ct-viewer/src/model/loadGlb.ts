import type * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'meshoptimizer/decoder'
import { fetchBuffer } from '../lib/fetchCache'

MeshoptDecoder.useWorkers?.(Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)))

/** Load a result's web model. The download usually started when the manifest arrived; this reads the same bytes. */
export async function loadGlb(url: string): Promise<THREE.Group> {
  const loader = new GLTFLoader()
  loader.setMeshoptDecoder(MeshoptDecoder)
  const buf = await fetchBuffer(url)
  return (await loader.parseAsync(buf, new URL('.', new URL(url, location.href)).href)).scene
}
