#!/usr/bin/env node
// Latency harness (DW-2, ANN-83): opens one processed case in Chromium and records, per network profile and cache
// state, the milestones of the latency budget. Works against the current viewer (window.__ctvTimings) and against
// older builds without it (the same milestones are then observed from outside: resource timing, the __ctv /
// __ctvVolume hooks, the slice spinner).
//
//   node tools/latency_harness.mjs --url http://127.0.0.1:8123 --job <24 hex> [--runs 3] [--profiles none,fast4g,slow4g]
//                                  [--out results.json] [--label after]
//
// The server must already be running (CTAPP_DEV=1 uvicorn emgmirror.ctapp.server:app ...) with the case in its
// CTAPP_DATA (scripts/make_latency_fixture.py). Service workers are blocked: CDP network throttling does not
// apply to a service worker's own requests, so they would make throttled numbers look better than they are.
// "cold" is a new browser context (empty HTTP cache); "warm" reloads the case in the same context.
//
// Profiles are Chrome DevTools' presets: Fast 4G = 9 Mbps x 0.9 down, 1.5 Mbps x 0.9 up, 165 ms RTT;
// Slow 4G = 1.6 Mbps x 0.9 down, 750 kbps x 0.9 up, 562.5 ms RTT.
import { chromium } from '@playwright/test'
import fs from 'node:fs'

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : dflt
}
const URL_ = arg('url')
const JOB = arg('job')
const RUNS = Number(arg('runs', '3'))
const PROFILES = arg('profiles', 'none,fast4g,slow4g').split(',')
const OUT = arg('out', '')
const LABEL = arg('label', '')
if (!URL_ || !/^[0-9a-f]{24}$/.test(JOB ?? '')) {
  console.error('usage: --url http://host:port --job <24 hex>')
  process.exit(2)
}

export const PROFILE = {
  none: null,
  fast4g: { offline: false, latency: 60 * 2.75, downloadThroughput: ((9 * 1000 * 1000) / 8) * 0.9, uploadThroughput: ((1.5 * 1000 * 1000) / 8) * 0.9 },
  slow4g: { offline: false, latency: 150 * 3.75, downloadThroughput: ((1.6 * 1000 * 1000) / 8) * 0.9, uploadThroughput: ((750 * 1000) / 8) * 0.9 },
}

const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']

// in-page observer for builds without __ctvTimings: polls each animation frame and records when a hook appears
const OBSERVER = () => {
  const h = (window.__harness = {})
  const tick = () => {
    const now = Math.round(performance.now())
    if (h.firstMeshFrame === undefined && window.__ctv) h.firstMeshFrame = now
    if (h.firstVolumeFrame === undefined && window.__ctvVolume) h.firstVolumeFrame = Math.round(window.__ctvVolume.readyMs)
    if (h.slicesClicked !== undefined && h.slicesReady === undefined) {
      const sec = document.querySelector('.slice-view')
      if (sec && !sec.querySelector('.loading') && sec.querySelector('canvas')) h.slicesReady = now
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

async function milestones(page) {
  return page.evaluate(() => {
    const t = window.__ctvTimings ?? {}
    const h = window.__harness ?? {}
    const res = performance.getEntriesByType('resource')
    const manifest = res.find((e) => /\/(manifest|preview)\.json/.test(e.name))
    const bytes = res.filter((e) => e.name.includes('/results/')).reduce((s, e) => s + (e.transferSize || 0), 0)
    return {
      manifestLoaded: t.manifestLoaded ?? (manifest ? Math.round(manifest.responseEnd) : null),
      firstMeshFrame: t.firstMeshFrame ?? h.firstMeshFrame ?? null,
      firstVolumeFrame: t.firstVolumeFrame ?? h.firstVolumeFrame ?? null,
      fullVolumeFrame: t.fullVolumeFrame ?? (t.firstVolumeFrame === undefined ? (h.firstVolumeFrame ?? null) : null),
      resultBytes: bytes,
      openedOn: document.querySelector('[role=tab][aria-selected=true]')?.textContent?.trim() ?? null,
    }
  })
}

async function tab(page, name) {
  // click and time to the second animation frame (the new view has painted), the same rule as lib/timings.ts
  return page.evaluate(async (label) => {
    const btn = [...document.querySelectorAll('[role=tab]')].find((b) => b.textContent?.trim().startsWith(label))
    const t0 = performance.now()
    btn.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return Math.round(performance.now() - t0)
  }, name)
}

async function openCase(context, profile, mode) {
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  if (profile) await cdp.send('Network.emulateNetworkConditions', profile)
  const url = `${URL_}/?result=${encodeURIComponent(`/results/${JOB}/`)}&job=${JOB}`
  await page.goto(url, { waitUntil: 'commit' })
  const out = {}
  if (mode === 'volume') {
    // open the 3D volume tab as soon as it can be clicked: first volume frame (progressive: the small step)
    const btn = page.getByRole('tab', { name: '3D volume' })
    await btn.waitFor({ timeout: 120_000 })
    await btn.click()
    await page.waitForFunction(() => (window.__ctvTimings?.fullVolumeFrame ?? window.__harness?.firstVolumeFrame) !== undefined, null, { timeout: 300_000, polling: 100 })
  } else {
    // first 3D frame of any kind: the model, or the volume render when the viewer opened on that tab (the
    // pre-DW-2 viewer often did, for a finished case opened with &job=: a race with preview.json)
    await page.waitForFunction(
      () => (window.__ctvTimings?.firstMeshFrame ?? window.__harness?.firstMeshFrame ?? window.__ctvTimings?.firstVolumeFrame ?? window.__harness?.firstVolumeFrame) !== undefined,
      null,
      { timeout: 300_000, polling: 100 },
    )
  }
  Object.assign(out, await milestones(page))
  out.first3DFrame = Math.min(...[out.firstMeshFrame, out.firstVolumeFrame].filter((x) => typeof x === 'number'))
  if (mode === 'switch') {
    // views must be the same for both builds: start on the model
    if (out.openedOn !== '3D model') {
      await tab(page, '3D model')
      await page.waitForFunction(() => (window.__ctvTimings?.firstMeshFrame ?? window.__harness?.firstMeshFrame) !== undefined, null, { timeout: 300_000, polling: 100 })
    }
    await page.evaluate(() => (window.__harness.slicesClicked = Math.round(performance.now())))
    const clicked = await page.evaluate(() => window.__harness.slicesClicked)
    await tab(page, 'CT slices').catch(() => tab(page, 'Slices'))
    await page.waitForFunction(() => (window.__ctvTimings?.slicesReady ?? window.__harness?.slicesReady) !== undefined, null, { timeout: 300_000, polling: 50 })
    const sr = await page.evaluate(() => window.__ctvTimings?.slicesReady ?? window.__harness?.slicesReady)
    out.slicesReadyAfterClick = sr - clicked
    const sw = []
    for (const name of ['3D model', 'CT slices', '3D model', 'CT slices', '3D model']) sw.push(await tab(page, name))
    out.viewSwitchMs = sw
  }
  await cdp.detach().catch(() => undefined)
  await page.close()
  return out
}

const median = (xs) => {
  if (xs.some((x) => typeof x === 'string')) return xs.join('|')
  const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b)
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null
}

const browser = await chromium.launch({ args: ARGS, executablePath: process.env.PW_CHROMIUM || undefined })
const results = { label: LABEL, url: URL_, job: JOB, runs: RUNS, when: new Date().toISOString(), rows: [] }
for (const prof of PROFILES) {
  for (const mode of ['model', 'volume', 'switch']) {
    if (mode !== 'model' && prof === 'slow4g') continue // the open-case budget is what slow 4G is measured for
    const cold = []
    const warm = []
    for (let i = 0; i < RUNS; i++) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
      await context.addInitScript(OBSERVER)
      cold.push(await openCase(context, PROFILE[prof], mode))
      warm.push(await openCase(context, PROFILE[prof], mode))
      await context.close()
      process.stderr.write(`${LABEL} ${prof} ${mode} run ${i + 1}: cold ${JSON.stringify(cold.at(-1))} warm ${JSON.stringify(warm.at(-1))}\n`)
    }
    for (const [cache, rows] of [['cold', cold], ['warm', warm]]) {
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))]
      const med = Object.fromEntries(keys.map((k) => [k, Array.isArray(rows[0][k]) ? median(rows.flatMap((r) => r[k] ?? [])) : median(rows.map((r) => r[k]))]))
      results.rows.push({ profile: prof, mode, cache, median: med, all: rows })
    }
  }
}
await browser.close()
const text = JSON.stringify(results, null, 1)
if (OUT) fs.writeFileSync(OUT, text)
for (const r of results.rows) console.log(r.profile, r.mode, r.cache, JSON.stringify(r.median))
