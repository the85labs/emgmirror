// Pin a case to this device for use without a network (OR mode, ANN-86 DW-5).
//
// STUB: DW-2 (latency engine) replaces this file with the real implementation, which caches the case's files
// through the offline service worker. The API below (pinCase, unpinCase, isPinned, listPinned) is the contract
// DW-5 builds against; keep it when replacing the body. This stub only records the pin in this browser
// (localStorage, one key per job so `forgetJob` clears it when the case is deleted) and stores no image data.

const PREFIX = 'ctv-pin:'

export async function pinCase(job: string): Promise<void> {
  try {
    localStorage.setItem(PREFIX + job, new Date().toISOString())
  } catch {
    throw new Error('This browser does not allow saving on this device.')
  }
}

export async function unpinCase(job: string): Promise<void> {
  try {
    localStorage.removeItem(PREFIX + job)
  } catch {
    /* storage unavailable: nothing pinned */
  }
}

export async function isPinned(job: string): Promise<boolean> {
  try {
    return localStorage.getItem(PREFIX + job) !== null
  } catch {
    return false
  }
}

export async function listPinned(): Promise<string[]> {
  const out: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(PREFIX)) out.push(k.slice(PREFIX.length))
    }
  } catch {
    /* storage unavailable */
  }
  return out.sort()
}
