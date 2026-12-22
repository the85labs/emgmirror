import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

// DW-2 (ANN-83) latency engine, end to end against the REAL upload server (emgmirror.ctapp.server, CTAPP_DEV=1, its
// own temporary CTAPP_DATA) and a processed CT made by scripts/make_latency_fixture.py: the server's own preview and
// meshing code on a synthetic phantom (no download, no patient data). LATENCY_DATA=<CTAPP_DATA> and
// LATENCY_JOB=<job> run the same tests on a real processed case instead (docs/ct_platform/results/latency_*.md).
//
// Budget (Doctor 3D Workspace plan): a processed case opens in <= 1 s when cached and <= 3 s cold on 4G (first 3D
// frame); a view switch takes <= 200 ms; a pinned case opens offline. CI runs WebGL in software (SwiftShader) on
// shared runners, so every limit is multiplied by LATENCY_SLACK (default 3; set 1 on a real-GPU device run). The
// measured values are printed so a regression shows before it breaks the budget.
//
// Network: Chrome DevTools' "Fast 4G" preset through CDP (9 Mbps x 0.9 down, 1.5 Mbps x 0.9 up, 165 ms RTT).
// Service workers are blocked in the budget tests (CDP throttling does not apply to a worker's own requests) and
// allowed in the offline / delete tests, which are about the service worker.

const VIEWER = path.join(import.meta.dirname, '..')
const REPO = path.join(VIEWER, '..', '..')
const PYTHON = process.env.CTAPP_PYTHON || 'python3'
const SLACK = Number(process.env.LATENCY_SLACK || 3)
const FAST_4G = { offline: false, latency: 60 * 2.75, downloadThroughput: ((9 * 1000 * 1000) / 8) * 0.9, uploadThroughput: ((1.5 * 1000 * 1000) / 8) * 0.9 }
const JOB = process.env.LATENCY_JOB || '0da7e0c0de0da7e0c0de0001'
const JOB2 = 'de1e7ede1e7ede1e7ede1e7e' // a copy of JOB, deleted by the delete test

let tmp = ''
let data = ''
let server: ChildProcess | null = null
let serverLog = ''
let base = ''

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

test.beforeAll(async () => {
  test.setTimeout(600_000)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctapp-latency-'))
  if (process.env.LATENCY_DATA) {
    data = path.join(tmp, 'data')
    fs.mkdirSync(path.join(data, 'jobs'), { recursive: true })
    fs.cpSync(path.join(process.env.LATENCY_DATA, 'jobs', JOB), path.join(data, 'jobs', JOB), { recursive: true })
  } else {
    data = path.join(tmp, 'data')
    const r = spawnSync(PYTHON, ['scripts/make_latency_fixture.py', '--data', data, '--synthetic', '--job', JOB], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: path.join(REPO, 'src') },
    })
    if (r.status !== 0) throw new Error(`fixture failed: ${r.stderr}`)
  }
  fs.cpSync(path.join(data, 'jobs', JOB), path.join(data, 'jobs', JOB2), { recursive: true })
  fs.rmSync(path.join(data, 'jobs', JOB2, 'http_cache'), { recursive: true, force: true })

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(PYTHON, ['-m', 'uvicorn', 'emgmirror.ctapp.server:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: REPO,
    env: { ...process.env, PYTHONPATH: path.join(REPO, 'src'), CTAPP_DATA: data, CTAPP_WEB: path.join(VIEWER, 'dist'), CTAPP_DEV: '1', PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const keep = (b: Buffer) => (serverLog = (serverLog + b.toString()).slice(-20_000))
  server.stdout!.on('data', keep)
  server.stderr!.on('data', keep)
  const t0 = Date.now()
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited:\n${serverLog}`)
    try {
      if ((await fetch(`${base}/api/health`)).ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > 60_000) throw new Error(`server did not start:\n${serverLog}`)
    await new Promise((r) => setTimeout(r, 250))
  }
})

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 300))
    if (server.exitCode === null) server.kill('SIGKILL')
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const caseUrl = (job = JOB) => `${base}/?result=${encodeURIComponent(`/results/${job}/`)}&job=${job}`
type Timings = { manifestLoaded?: number; firstMeshFrame?: number; firstVolumeFrame?: number; fullVolumeFrame?: number; slicesReady?: number; viewSwitches: { from: string; to: string; ms: number }[] }
const timings = (page: Page) => page.evaluate(() => (window as unknown as { __ctvTimings: Timings }).__ctvTimings)
const waitFor = (page: Page, key: keyof Timings, timeout = 180_000) =>
  page.waitForFunction((k) => (window as unknown as { __ctvTimings?: Record<string, unknown> }).__ctvTimings?.[k] !== undefined, key, { timeout, polling: 50 })

async function throttle(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', FAST_4G)
}

const report = (name: string, v: unknown) => console.log(`[latency] ${name}: ${JSON.stringify(v)}`)

test.describe('latency budget', () => {
  test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })

  test('a cached case opens with its first 3D frame within 1 s (x slack)', async ({ page }) => {
    await page.goto(caseUrl())
    await waitFor(page, 'firstMeshFrame')
    // second open in the same browser: manifest revalidated (304), model and volumes from the immutable cache
    await page.goto(caseUrl())
    await waitFor(page, 'firstMeshFrame')
    const t = await timings(page)
    const fromCache = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter((e) => (e as PerformanceResourceTiming).name.includes('combined_web.glb'))
        .map((e) => (e as PerformanceResourceTiming).transferSize),
    )
    report('cached open', { ...t, glbTransferBytes: fromCache })
    expect(fromCache.every((b) => b === 0)).toBe(true) // the model came from the browser cache, no request at all
    expect(t.firstMeshFrame!).toBeLessThanOrEqual(1000 * SLACK)
  })

  test('a cold case on Fast 4G: first 3D frame within 3 s (x slack); the small volume renders before the full one', async ({ page, context }) => {
    await throttle(context, page)
    await page.goto(caseUrl())
    await waitFor(page, 'firstMeshFrame')
    const t = await timings(page)
    report('cold fast4g open', t)
    expect(t.firstMeshFrame!).toBeLessThanOrEqual(3000 * SLACK)

    // progressive volume, cold: a fresh context so ct_small and ct_render both come over the throttled network
    const ctx2 = await context.browser()!.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
    const p2 = await ctx2.newPage()
    await throttle(ctx2, p2)
    await p2.goto(caseUrl())
    await p2.getByRole('tab', { name: '3D volume' }).click()
    await waitFor(p2, 'fullVolumeFrame')
    const v = await timings(p2)
    report('cold fast4g volume', v)
    expect(v.firstVolumeFrame!).toBeLessThan(v.fullVolumeFrame!) // something was on screen before the full volume
    expect(v.firstVolumeFrame!).toBeLessThanOrEqual(3000 * SLACK)
    await ctx2.close()
  })

  test('view switches take at most 200 ms (x slack) once the views are open', async ({ page }) => {
    await page.goto(caseUrl())
    await waitFor(page, 'firstMeshFrame')
    await page.getByRole('tab', { name: 'CT slices' }).click()
    await waitFor(page, 'slicesReady')
    await page.getByRole('tab', { name: '3D volume' }).click()
    // the full volume replacing the small one is decoded on the main thread (NiiVue): switches are measured after
    await waitFor(page, 'fullVolumeFrame')
    for (const name of ['3D model', 'CT slices', '3D volume', '3D model', 'CT slices', '3D model']) {
      await page.getByRole('tab', { name }).click()
      await page.waitForTimeout(150)
    }
    const t = await timings(page)
    const later = t.viewSwitches.slice(2) // the first two opened views for the first time (download + set-up)
    report('view switches', t.viewSwitches)
    expect(later.length).toBeGreaterThanOrEqual(6)
    for (const s of later) expect(s.ms, `${s.from} -> ${s.to}`).toBeLessThanOrEqual(200 * SLACK)
  })
})

// ------------------------------------------------------------------ offline pin, delete, owner change, prefetch
const cachedPaths = (page: Page) =>
  page.evaluate(async () => {
    const out: string[] = []
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) out.push(`${n} ${new URL(r.url).pathname}${new URL(r.url).search}`)
    return out.sort()
  })

async function openAndPin(page: Page, job: string) {
  await page.goto(caseUrl(job))
  await waitFor(page, 'firstMeshFrame')
  await page.evaluate(() => navigator.serviceWorker.ready)
  const pin = page.getByTestId('pin-case')
  await expect(pin).toHaveAttribute('aria-pressed', 'false')
  await pin.click()
  await expect(pin).toHaveAttribute('aria-pressed', 'true', { timeout: 120_000 })
}

test.describe('offline pin', () => {
  test.use({ serviceWorkers: 'allow', viewport: { width: 1280, height: 800 } })

  test('a pinned case opens with the network off: 3D model, 3D volume and slices', async ({ page, context }) => {
    await openAndPin(page, JOB)
    const pinned = await cachedPaths(page)
    expect(pinned.some((p) => p.includes(`/results/${JOB}/manifest.json`))).toBe(true)
    expect(pinned.some((p) => /combined_web\.glb\?v=[0-9a-f]{32}/.test(p))).toBe(true)
    expect(pinned.some((p) => /ct_small\.nii\.gz\?v=/.test(p))).toBe(true)
    expect(pinned.every((p) => !p.startsWith('ctv-pin-') || p.includes(JOB) || p.endsWith('/__ctv/pins.json'))).toBe(true)

    await context.setOffline(true)
    const page2 = await context.newPage()
    await page2.goto(caseUrl(JOB))
    await waitFor(page2, 'firstMeshFrame', 60_000)
    report('offline pinned open', await timings(page2))
    expect((await timings(page2)).firstMeshFrame!).toBeLessThanOrEqual(1000 * SLACK)
    await page2.getByRole('tab', { name: '3D volume' }).click()
    await waitFor(page2, 'fullVolumeFrame', 60_000)
    await page2.getByRole('tab', { name: 'CT slices' }).click()
    await waitFor(page2, 'slicesReady', 60_000)
    await expect(page2.getByRole('alert')).toHaveCount(0)
    await context.setOffline(false)
  })

  test('deleting a pinned case clears its pin, its Cache Storage copies and the browser HTTP cache', async ({ page }) => {
    await openAndPin(page, JOB2)
    const glb = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).find((u) => u.includes('combined_web.glb?v='))!)
    // the immutable copy is in the HTTP cache before the delete
    expect(await page.evaluate((u) => fetch(u, { cache: 'only-if-cached', mode: 'same-origin' }).then((r) => r.ok, () => false), glb)).toBe(true)

    await page.getByTestId('delete-upload').click()
    await page.getByTestId('delete-dialog').getByRole('button', { name: 'Delete permanently' }).click()
    await expect(page.getByTestId('deleted-notice')).toBeVisible()
    const left = await cachedPaths(page)
    expect(left.filter((p) => p.includes(JOB2))).toEqual([])
    const index = await page.evaluate(async () => {
      for (const n of await caches.keys()) if (n.startsWith('ctv-pin-')) return (await (await (await caches.open(n)).match('/__ctv/pins.json'))?.json()) ?? []
      return []
    })
    expect(index.map((p: { job: string }) => p.job)).not.toContain(JOB2)
    // Clear-Site-Data: "cache" emptied the HTTP cache; the server answers 404 for every file of the job
    expect(await page.evaluate((u) => fetch(u, { cache: 'only-if-cached', mode: 'same-origin' }).then((r) => r.ok, () => false), glb)).toBe(false)
    expect((await page.request.get(glb)).status()).toBe(404)
    expect((await page.request.get(`${base}/results/${JOB2}/manifest.json`)).status()).toBe(404)
  })

  test('another signed-in user on this browser never gets the previous user\'s cached cases', async ({ page }) => {
    await page.goto(`${base}/`)
    await page.evaluate(async () => {
      const c = await caches.open('ctv-pin-previoususer01')
      await c.put('/results/0123456789abcdef01234567/manifest.json', new Response('{}'))
      await c.put('/__ctv/pins.json', new Response('[{"job":"0123456789abcdef01234567"}]'))
      localStorage.setItem('ctv-cache-owner', 'previoususer01')
      localStorage.setItem('ctv-recent-cases', '["0123456789abcdef01234567"]')
    })
    await page.goto(caseUrl(JOB))
    await waitFor(page, 'firstMeshFrame')
    await expect.poll(() => page.evaluate(() => caches.has('ctv-pin-previoususer01'))).toBe(false)
    const owner = await page.evaluate(() => localStorage.getItem('ctv-cache-owner'))
    const cfg = await (await page.request.get(`${base}/api/config`)).json()
    expect(owner).toBe(cfg.cache_key)
    expect(await page.evaluate(() => localStorage.getItem('ctv-recent-cases'))).not.toContain('0123456789abcdef01234567')
  })

  test('the home screen prefetches the manifest and small volume of recent cases at low priority', async ({ page }) => {
    await page.goto(caseUrl(JOB)) // opening a case records it as recent
    await waitFor(page, 'firstMeshFrame')
    await expect.poll(() => page.evaluate(() => localStorage.getItem('ctv-recent-cases') ?? '')).toContain(JOB)
    await page.goto(`${base}/`)
    await page.waitForFunction(() => Array.isArray((window as unknown as { __ctvPrefetched?: string[] }).__ctvPrefetched), null, { timeout: 30_000 })
    expect(await page.evaluate(() => (window as unknown as { __ctvPrefetched: string[] }).__ctvPrefetched)).toContain(JOB) // the newest cases of the library (ANN-82)
    const urls = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name))
    expect(urls.some((u) => u.includes(`/results/${JOB}/manifest.json`))).toBe(true)
    expect(urls.some((u) => u.includes(`/results/${JOB}/ct_small.nii.gz?v=`))).toBe(true)
  })
})
