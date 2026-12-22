// Result-file URLs that can be cached for good, and one shared download per file (DW-2, ANN-83).
//
// The upload server lists the content hash of every result file in each JSON document it serves
// (`file_versions`, see src/emgmirror/ctapp/http_cache.py). A file requested as `<name>?v=<hash>` is answered
// with `Cache-Control: private, max-age=31536000, immutable`: the browser then never asks again. Without a
// hash (static sample folders, older servers) the plain URL is used and nothing changes.

import { join } from './manifest'

export type FileVersions = Record<string, string> | undefined | null

/** `base + file`, with `?v=<content hash>` when the result lists one for that file. */
export function versioned(base: string, file: string, versions: FileVersions): string {
  const url = join(base, file)
  const v = versions?.[file]
  if (!v || /^(https?:)?\/\//.test(file) || file.startsWith('/')) return url
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(v)}`
}

const buffers = new Map<string, Promise<ArrayBuffer>>()

/**
 * Download `url` once and share the bytes: the 3D model starts downloading as soon as the manifest names it,
 * before the 3D view's code has loaded, and the view then reads the same download. Failed downloads are not kept.
 */
export function fetchBuffer(url: string, init?: RequestInit): Promise<ArrayBuffer> {
  const abs = new URL(url, location.href).href
  let p = buffers.get(abs)
  if (!p) {
    p = fetch(abs, init).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${new URL(abs).pathname.split('/').pop()}`)
      return r.arrayBuffer()
    })
    p.catch(() => buffers.delete(abs))
    buffers.set(abs, p)
  }
  return p
}

/** Drop shared downloads of one job (after it is deleted). */
export function dropBuffers(job: string): void {
  for (const k of [...buffers.keys()]) if (k.includes(`/results/${job}/`)) buffers.delete(k)
}
