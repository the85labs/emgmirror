// iPad Safari drops the graphics context when the app goes to the background or memory runs short, and does not
// always give it back. Both 3D views answer the same way: build a fresh canvas once the page is visible again.

const WINDOW_MS = 60_000
const MAX_IN_WINDOW = 3

/** Counts lost contexts; `false` when they come so fast that rebuilding again would only loop. */
export class RestoreBudget {
  private times: number[] = []
  allow(now = performance.now()): boolean {
    this.times = this.times.filter((t) => now - t < WINDOW_MS)
    this.times.push(now)
    return this.times.length <= MAX_IN_WINDOW
  }
}

/** Run `fn` shortly after the page is visible (now, or when the user comes back). Returns a cancel function. */
export function whenVisible(fn: () => void, delay = 300): () => void {
  let timer = 0
  const arm = () => {
    if (document.visibilityState !== 'visible') return
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      document.removeEventListener('visibilitychange', arm)
      fn()
    }, delay)
  }
  arm()
  document.addEventListener('visibilitychange', arm)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', arm)
  }
}

export const RESTORE_COPY = {
  restoring: 'The device paused the 3D view. Restoring it.',
  stopped: 'The device stopped the 3D view. Reload the page to see it again.',
}
