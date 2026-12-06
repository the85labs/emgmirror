import { useEffect, useRef, useState } from 'react'
import { ABOUT_COPY, sideName, viewName } from './copy'
import type { Confirmed, XrayImage, XrayReferenceManifest } from './contract'
import './labels.css'

/**
 * ANN-67 X6 (OWNER: X6). About panel (D4), a modal dialog opened from the badge (D1).
 * - Attribution from public/demo/whole-skeleton/SOURCE.txt: the dataset with its DOI, the source paper DOI, the
 *   NLM Visible Human Project, the licence, "converted and decimated", and "female subject, Visible Human"
 *   (the ONLY place "female" appears in X-ray mode: this component renders nothing while closed).
 * - "Region chosen by: you" / "from the file, confirmed by you" (from `confirmed.region_source`).
 * - B4: changes made after viewing (side / region / view between confirm revisions in this session) and the
 *   fields where the user's choice differs from the file (`confirmed.overrides`).
 *
 * The component stays mounted while closed so it can record every confirmed revision it sees.
 */
type Change = { field: string; from: string; to: string; revision: number }

function regionName(manifest: XrayReferenceManifest, id: string | null): string {
  if (id === null) return ABOUT_COPY.notOnBody
  return manifest.regions.find((r) => r.id === id)?.display ?? id
}

function diff(manifest: XrayReferenceManifest, a: Confirmed, b: Confirmed): Change[] {
  const out: Change[] = []
  if (a.region !== b.region) out.push({ field: 'Body area', from: regionName(manifest, a.region), to: regionName(manifest, b.region), revision: b.revision })
  if (a.side !== b.side) out.push({ field: 'Side', from: sideName(a.side), to: sideName(b.side), revision: b.revision })
  if (a.view !== b.view) out.push({ field: 'View', from: viewName(a.view), to: viewName(b.view), revision: b.revision })
  return out
}

const FIELD_NAME: Record<string, string> = { region: 'Body area', side: 'Side', view: 'View' }

function overrideValue(manifest: XrayReferenceManifest, field: string, value: string | null): string {
  return field === 'region' ? regionName(manifest, value) : field === 'side' ? sideName(value) : viewName(value)
}

export default function AboutModel(props: { manifest: XrayReferenceManifest; image: XrayImage; open: boolean; onClose: () => void }) {
  const { manifest, image, open, onClose } = props
  const last = useRef<Confirmed | null>(image.confirmed)
  const [changes, setChanges] = useState<Change[]>([])
  const closeRef = useRef<HTMLButtonElement>(null)
  const opener = useRef<Element | null>(null)

  // B4: record each change between confirmed revisions seen in this session
  useEffect(() => {
    const next = image.confirmed
    const prev = last.current
    if (next && prev && next.revision !== prev.revision) {
      const found = diff(manifest, prev, next)
      if (found.length) setChanges((c) => [...c, ...found])
    }
    last.current = next
  }, [image.confirmed, manifest])

  // focus moves into the dialog when it opens and back to the badge when it closes; Escape closes it
  const closeFn = useRef(onClose)
  closeFn.current = onClose
  useEffect(() => {
    if (!open) return
    opener.current = document.activeElement
    closeRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeFn.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (opener.current instanceof HTMLElement) opener.current.focus()
    }
  }, [open])

  if (!open) return null
  const c = image.confirmed
  const overrides = c?.overrides ?? []
  return (
    <div className="xray-about-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section className="xray-about" data-testid="xray-about" role="dialog" aria-modal="true" aria-labelledby="xray-about-title">
        <button ref={closeRef} type="button" className="xray-about-close" onClick={onClose}>
          {ABOUT_COPY.close}
        </button>
        <h2 id="xray-about-title">{ABOUT_COPY.title}</h2>
        <h3>{ABOUT_COPY.whatTitle}</h3>
        <p>{ABOUT_COPY.what}</p>

        <h3>{ABOUT_COPY.choiceTitle}</h3>
        {c ? (
          <>
            <p data-testid="xray-about-region-source">
              {c.region_source === 'file_confirmed' ? ABOUT_COPY.regionFromFile : ABOUT_COPY.regionFromUser}
            </p>
            <p data-testid="xray-about-choice">{ABOUT_COPY.choiceLine(regionName(manifest, c.region), c.side ? sideName(c.side) : '', viewName(c.view))}</p>
          </>
        ) : null}
        <h3>{ABOUT_COPY.changesTitle}</h3>
        <ul data-testid="xray-about-changes">
          {changes.map((ch, i) => (
            <li key={`c${i}`}>{ABOUT_COPY.changeLine(ch.field, ch.from, ch.to)}</li>
          ))}
          {overrides.map((o) => (
            <li key={`o${o.field}`}>
              {ABOUT_COPY.fileOverride(FIELD_NAME[o.field] ?? o.field, overrideValue(manifest, o.field, o.file_value), overrideValue(manifest, o.field, o.user_value))}
            </li>
          ))}
          {changes.length === 0 && overrides.length === 0 && <li>{ABOUT_COPY.noChanges}</li>}
        </ul>

        <h3>{ABOUT_COPY.sourceTitle}</h3>
        <ul data-testid="xray-about-source">
          <li>
            {ABOUT_COPY.datasetBy}: {ABOUT_COPY.datasetTitle}.{' '}
            <a href={ABOUT_COPY.datasetDoi} target="_blank" rel="noreferrer noopener">
              {ABOUT_COPY.datasetDoi}
            </a>
          </li>
          <li>
            {ABOUT_COPY.paperBy}:{' '}
            <a href={ABOUT_COPY.paperDoi} target="_blank" rel="noreferrer noopener">
              {ABOUT_COPY.paperDoi}
            </a>
          </li>
          <li>{ABOUT_COPY.nlm}</li>
          <li>{ABOUT_COPY.subject}</li>
          <li>{ABOUT_COPY.licence}</li>
        </ul>
        <p>{ABOUT_COPY.processing}</p>
      </section>
    </div>
  )
}
