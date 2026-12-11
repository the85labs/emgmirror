import { useEffect, useRef, useState } from 'react'
import type { ActiveTool } from './ToolOverlay'
import { TOOLS_COPY } from './toolsCopy'
import { LIMITS } from './workspace'
import type { SaveState } from './useWorkspace'

interface Props {
  tool: ActiveTool
  onTool: (t: ActiveTool) => void
  /** taps can place points on the current view */
  canPlace: boolean
  editable: boolean
  /** points placed so far for the active tool (for the hint) */
  step: number
  saveState: SaveState
  onBookmark: (name: string) => void
  bookmarkCount: number
  onSnapshot: () => void
  /** a note position was picked: ask for its text */
  noteAt: boolean
  onNote: (text: string | null) => void
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))

/** Tool buttons, keyboard shortcuts (M A N B S Esc ?) and the note / bookmark / shortcuts dialogs (ANN-85). */
export default function ToolsBar(p: Props) {
  const [askBookmark, setAskBookmark] = useState(false)
  const [help, setHelp] = useState(false)
  const pRef = useRef(p)
  pRef.current = p

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target) || e.defaultPrevented) return
      const cur = pRef.current
      if (document.querySelector('dialog[open]')) return
      const k = e.key
      const toggle = (t: Exclude<ActiveTool, null>) => cur.editable && cur.onTool(cur.tool === t ? null : t)
      if (k === 'Escape') {
        if (cur.tool) cur.onTool(null)
        return
      }
      if (k === '?') setHelp(true)
      else if (k === 'm' || k === 'M') toggle('distance')
      else if (k === 'a' || k === 'A') toggle('angle')
      else if (k === 'n' || k === 'N') toggle('note')
      else if (k === 'b' || k === 'B') setAskBookmark(true)
      else if (k === 's' || k === 'S') cur.onSnapshot()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const hint = p.tool ? (p.canPlace ? TOOLS_COPY.hint[p.tool]?.[Math.min(p.step, TOOLS_COPY.hint[p.tool].length - 1)] : TOOLS_COPY.unavailable) : null
  const btn = (t: Exclude<ActiveTool, null>, label: string, title: string, key: string) => (
    <button type="button" aria-pressed={p.tool === t} title={title} aria-keyshortcuts={key} disabled={!p.editable} onClick={() => p.onTool(p.tool === t ? null : t)}>
      {label}
    </button>
  )
  const saved =
    p.saveState === 'local' ? TOOLS_COPY.savedLocal : p.saveState === 'saving' ? TOOLS_COPY.saving : p.saveState === 'error' ? TOOLS_COPY.saveFailed : p.saveState === 'saved' ? TOOLS_COPY.saved : ''
  return (
    <div className="toolbar doctor-tools" role="toolbar" aria-label={TOOLS_COPY.toolbar} data-testid="doctor-tools">
      <div className="group" role="group" aria-label={TOOLS_COPY.toolbar}>
        {btn('distance', TOOLS_COPY.measure, TOOLS_COPY.measureTitle, 'M')}
        {btn('angle', TOOLS_COPY.angle, TOOLS_COPY.angleTitle, 'A')}
        {btn('note', TOOLS_COPY.note, TOOLS_COPY.noteTitle, 'N')}
      </div>
      <div className="group">
        <button type="button" title={TOOLS_COPY.bookmarkTitle} aria-keyshortcuts="B" onClick={() => setAskBookmark(true)}>
          {TOOLS_COPY.bookmark}
        </button>
        <button type="button" title={TOOLS_COPY.snapshotTitle} aria-keyshortcuts="S" onClick={p.onSnapshot}>
          {TOOLS_COPY.snapshot}
        </button>
        <button type="button" className="help-key" aria-label={TOOLS_COPY.help} title={TOOLS_COPY.help} aria-keyshortcuts="?" onClick={() => setHelp(true)}>
          ?
        </button>
      </div>
      {p.tool && (
        <span className="hint" role="status" data-testid="tool-hint">
          {hint}{' '}
          <button type="button" className="link-btn" onClick={() => p.onTool(null)}>
            {TOOLS_COPY.cancel}
          </button>
        </span>
      )}
      <span className="save-state" role="status" aria-live="polite" data-testid="workspace-state">
        {saved}
      </span>
      {askBookmark && (
        <TextDialog
          title={TOOLS_COPY.bookmarkDialog}
          label={TOOLS_COPY.bookmarkName}
          initial={TOOLS_COPY.bookmarkDefault(p.bookmarkCount + 1)}
          max={LIMITS.name}
          submit={TOOLS_COPY.save}
          onDone={(v) => {
            setAskBookmark(false)
            if (v) p.onBookmark(v)
          }}
        />
      )}
      {p.noteAt && <TextDialog title={TOOLS_COPY.noteDialog} label={TOOLS_COPY.noteLabel} placeholder={TOOLS_COPY.notePlaceholder} initial="" max={LIMITS.text} submit={TOOLS_COPY.noteSave} onDone={p.onNote} multiline />}
      {help && <ShortcutsDialog onClose={() => setHelp(false)} />}
    </div>
  )
}

function TextDialog(p: { title: string; label: string; placeholder?: string; initial: string; max: number; submit: string; multiline?: boolean; onDone: (v: string | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [v, setV] = useState(p.initial)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
  }, [])
  const id = useRef(`td${Math.random().toString(36).slice(2, 8)}`).current
  return (
    <dialog ref={ref} className="tool-dialog" aria-labelledby={`${id}-t`} onCancel={() => p.onDone(null)}>
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault()
          p.onDone(v.trim() ? v.trim().slice(0, p.max) : null)
        }}
      >
        <h2 id={`${id}-t`}>{p.title}</h2>
        <label htmlFor={id}>{p.label}</label>
        {p.multiline ? (
          <textarea id={id} value={v} maxLength={p.max} rows={3} placeholder={p.placeholder} autoFocus onChange={(e) => setV(e.target.value)} />
        ) : (
          <input id={id} value={v} maxLength={p.max} autoFocus onChange={(e) => setV(e.target.value)} />
        )}
        <div className="dialog-actions">
          <button type="button" onClick={() => p.onDone(null)}>
            {TOOLS_COPY.cancel}
          </button>
          <button type="submit" className="primary" disabled={!v.trim()}>
            {p.submit}
          </button>
        </div>
      </form>
    </dialog>
  )
}

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
  }, [])
  return (
    <dialog ref={ref} className="tool-dialog" aria-labelledby="kb-title" onCancel={onClose} data-testid="shortcuts">
      <h2 id="kb-title">{TOOLS_COPY.help}</h2>
      <table>
        <tbody>
          {TOOLS_COPY.shortcuts.map(([k, what]) => (
            <tr key={k}>
              <th scope="row">
                <kbd>{k}</kbd>
              </th>
              <td>{what}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>{TOOLS_COPY.shortcutsTouch}</p>
      <p className="approx-note">{TOOLS_COPY.approxTip}</p>
      <div className="dialog-actions">
        <button type="button" className="primary" onClick={onClose} autoFocus>
          {TOOLS_COPY.close}
        </button>
      </div>
    </dialog>
  )
}
