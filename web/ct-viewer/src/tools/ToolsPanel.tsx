import { formatValue, measureValue } from './measure'
import { TOOLS_COPY } from './toolsCopy'
import type { Annotation, Bookmark, Measurement, Workspace } from './workspace'

interface Props {
  ws: Workspace
  editable: boolean
  selected: string | null
  onGoMeasurement: (m: Measurement) => void
  onGoNote: (a: Annotation) => void
  onRestore: (b: Bookmark) => void
  onRemove: (id: string) => void
}

/** The list of measurements, notes and bookmarked views (ANN-85), with go-to, restore and delete. */
export default function ToolsPanel(p: Props) {
  const { measurements, annotations, bookmarks } = p.ws
  const counter = { distance: 0, angle: 0 }
  const names = new Map(measurements.map((m) => [m.id, m.kind === 'distance' ? TOOLS_COPY.distanceName(++counter.distance) : TOOLS_COPY.angleName(++counter.angle)]))
  return (
    <section className="tools-panel" aria-labelledby="tools-panel-title" data-testid="tools-panel">
      <h2 id="tools-panel-title">{TOOLS_COPY.panel}</h2>
      {measurements.length + annotations.length + bookmarks.length === 0 && <p className="hint">{TOOLS_COPY.panelEmpty}</p>}
      {measurements.length > 0 && (
        <>
          <h3>{TOOLS_COPY.measurements}</h3>
          <ul>
            {measurements.map((m) => {
              const name = names.get(m.id)!
              const value = formatValue(m.kind, measureValue(m.kind, m.points))
              return (
                <li key={m.id} className={p.selected === m.id ? 'selected' : ''} data-testid="measurement-item" data-id={m.id}>
                  <button type="button" className="link-btn" onClick={() => p.onGoMeasurement(m)} aria-label={TOOLS_COPY.show(`${name}, ${value}`)}>
                    {name}
                  </button>
                  <span className="value" title={TOOLS_COPY.approxTip} data-testid="measurement-value">
                    {value}
                  </span>
                  <span className="where">{TOOLS_COPY.onView[m.view]}</span>
                  {p.editable && (
                    <button type="button" className="icon" aria-label={TOOLS_COPY.remove(name)} onClick={() => p.onRemove(m.id)}>
                      ×
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}
      {annotations.length > 0 && (
        <>
          <h3>{TOOLS_COPY.notes}</h3>
          <ul>
            {annotations.map((a) => (
              <li key={a.id} className={p.selected === a.id ? 'selected' : ''} data-testid="note-item" data-id={a.id}>
                <button type="button" className="link-btn note-text" onClick={() => p.onGoNote(a)} aria-label={TOOLS_COPY.show(a.text)}>
                  {a.text}
                </button>
                {p.editable && (
                  <button type="button" className="icon" aria-label={TOOLS_COPY.remove(a.text)} onClick={() => p.onRemove(a.id)}>
                    ×
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {bookmarks.length > 0 && (
        <>
          <h3>{TOOLS_COPY.bookmarks}</h3>
          <ul>
            {bookmarks.map((b) => (
              <li key={b.id} data-testid="bookmark-item">
                <button type="button" className="bookmark-btn" onClick={() => p.onRestore(b)} aria-label={TOOLS_COPY.restore(b.name)}>
                  {b.name}
                </button>
                {p.editable && (
                  <button type="button" className="icon" aria-label={TOOLS_COPY.remove(b.name)} onClick={() => p.onRemove(b.id)}>
                    ×
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
