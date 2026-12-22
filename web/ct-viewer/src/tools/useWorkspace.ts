import { useCallback, useEffect, useRef, useState } from 'react'
import { emptyWorkspace, loadWorkspace, saveWorkspace, type Workspace } from './workspace'

export type SaveState = 'local' | 'idle' | 'saving' | 'saved' | 'error'

/**
 * The workspace of the upload `job` (ANN-85): loaded once, then saved (debounced) after every change. Without a job
 * (sample results, static hosting) it lives in this tab only. A failed save is retried on the next change and
 * every few seconds.
 */
export function useWorkspace(job: string | null, enabled: boolean) {
  const [ws, setWsState] = useState<Workspace>(emptyWorkspace)
  const [state, setState] = useState<SaveState>(job ? 'idle' : 'local')
  const loaded = useRef(!job)
  const dirty = useRef(false)
  const local = useRef(!job)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wsRef = useRef(ws)
  wsRef.current = ws
  const [attempt, setAttempt] = useState(0)
  const flushRef = useRef<() => Promise<void>>(async () => undefined)

  useEffect(() => {
    if (!job || !enabled || loaded.current) return
    let live = true
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    loadWorkspace(job)
      .then((w) => {
        if (!live) return
        if (!w) {
          // nothing stored server-side for this result: keep the workspace in this tab only
          local.current = true
          dirty.current = false
          setState('local')
          return
        }
        // changes made while loading win over the stored copy
        if (!dirty.current) setWsState(w)
        loaded.current = true
        setState('saved')
        if (dirty.current) void flushRef.current()
      })
      .catch(() => {
        // never overwrite a stored workspace that could not be read: saving waits until it loads
        if (!live) return
        setState('error')
        retryTimer = setTimeout(() => setAttempt((a) => a + 1), 4000)
      })
    return () => {
      live = false
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [job, enabled, attempt])

  const flush = useCallback(async () => {
    if (!job || local.current || !loaded.current || !dirty.current) return
    dirty.current = false
    setState('saving')
    try {
      await saveWorkspace(job, wsRef.current)
      setState(dirty.current ? 'saving' : 'saved')
    } catch {
      dirty.current = true
      setState('error')
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => void flush(), 5000)
    }
  }, [job])
  flushRef.current = flush

  const setWs = useCallback(
    (f: (w: Workspace) => Workspace) => {
      setWsState((w) => {
        const next = f(w)
        wsRef.current = next
        return next
      })
      if (!job || local.current) return
      dirty.current = true
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => void flush(), 400)
    },
    [job, flush],
  )

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  return { ws, setWs, state }
}
