import type { Page } from '@playwright/test'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

// Shared end-to-end harness (ANN-74; reused by the ANN-67 X-ray specs): starts the REAL upload server
// (emgmirror.ctapp.server under uvicorn) on a free port with its own temporary CTAPP_DATA, serving the built viewer
// (dist/). Specs keep their own modality-specific checks; only start/stop, the Python helper and evidence screenshots
// live here.
//
// Needs Python with the package's dependencies (pip install -e .). Interpreter: CTAPP_PYTHON if set (CI sets
// `python`), else the repo's .venv if there is one, else python3. Bare `python` is never the fallback: on Windows
// it can be the Microsoft Store alias, not a real interpreter.

export const VIEWER = path.join(import.meta.dirname, '..', '..')
export const REPO = path.join(VIEWER, '..', '..')
/** Where evidence screenshots go (the CI viewer job uploads from here). */
export const evidenceDir = path.join(VIEWER, 'test-results')
/** Test-only stand-in that makes segmentation unavailable (see its __init__.py). */
const NO_SEG = path.join(VIEWER, 'tests', 'e2e_upload', 'no_segmentation')

export function pythonFor(repo: string): string {
  if (process.env.CTAPP_PYTHON) return process.env.CTAPP_PYTHON
  const venv = process.platform === 'win32' ? path.join(repo, '.venv', 'Scripts', 'python.exe') : path.join(repo, '.venv', 'bin', 'python')
  return fs.existsSync(venv) ? venv : 'python3'
}

export const PYTHON = pythonFor(REPO)

/** Run Python in the repo (src/ on PYTHONPATH) and return its stdout; throws with stderr on failure. */
export function py(args: string[], env: NodeJS.ProcessEnv = {}): string {
  const r = spawnSync(PYTHON, args, { cwd: REPO, encoding: 'utf8', env: { ...process.env, PYTHONPATH: path.join(REPO, 'src'), ...env } })
  if (r.status !== 0) throw new Error(`${PYTHON} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.error}`)
  return r.stdout
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

export interface UploadServer {
  /** e.g. http://127.0.0.1:53124 */
  base: string
  /** The server's CTAPP_DATA folder (temporary; removed by stop()). */
  dataDir: string
  /** The last 20 kB of the server's stdout and stderr. */
  log: () => string
  /** Stops the server and removes its temporary data. */
  stop: () => Promise<void>
}

export interface UploadServerOptions {
  /** Make segmentation unavailable (default true): jobs then fail after intake with error_class model_unavailable. */
  noSegmentation?: boolean
}

export async function startUploadServer({ noSegmentation = true }: UploadServerOptions = {}): Promise<UploadServer> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-e2e-'))
  const dataDir = path.join(tmp, 'data')
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const pythonPath = [...(noSegmentation ? [NO_SEG] : []), path.join(REPO, 'src')].join(path.delimiter)
  const server = spawn(PYTHON, ['-m', 'uvicorn', 'emgmirror.ctapp.server:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: pythonPath, CTAPP_DATA: dataDir, CTAPP_WEB: path.join(VIEWER, 'dist'), PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  const keep = (b: Buffer) => (serverLog = (serverLog + b.toString()).slice(-20_000))
  server.stdout!.on('data', keep)
  server.stderr!.on('data', keep)

  const stop = async () => {
    if (server.exitCode === null) {
      server.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 300))
      if (server.exitCode === null) server.kill('SIGKILL')
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  const t0 = Date.now()
  for (;;) {
    if (server.exitCode !== null) {
      await stop()
      throw new Error(`upload server exited (${server.exitCode}):\n${serverLog}`)
    }
    try {
      if ((await fetch(`${base}/api/health`)).ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > 60_000) {
      await stop()
      throw new Error(`upload server did not start:\n${serverLog}`)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  return { base, dataDir, log: () => serverLog, stop }
}

/** Save an evidence screenshot as test-results/<name>.png and return its path. */
export async function shot(page: Page, name: string): Promise<string> {
  const file = path.join(evidenceDir, `${name}.png`)
  fs.mkdirSync(evidenceDir, { recursive: true })
  await page.screenshot({ path: file })
  return file
}
