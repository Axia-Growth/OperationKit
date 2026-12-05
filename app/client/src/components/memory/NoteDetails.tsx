import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { api } from '../../lib/api'
import { Badge, Button, IconButton, SectionLabel, SkeletonText, cn } from '../ui'
import { kindName, toneOf } from '../kb-wiki/kinds'
import { ACCESS_LABEL, noteAccess, type MemoryRole } from '../../../../shared/memory-access'
import { folderTag, friendlyDate, noteExcerpt } from './memoryView'

export interface NoteRef { rel: string; title: string; kind: string }

/* NoteDetails (obj 902314, Figma 36:4078 right panel) — one note beside the
   graph: what it says (first paragraph), its tag (the folder it lives in —
   access follows folders today), who can see it, the notes it links to, and
   Open note. Reads the note through /api/docs/file, the same read the editor
   does; changes nothing. */
export function NoteDetails({
  note,
  root,
  roles,
  linked,
  onOpen,
  onSelect,
  onClose,
  className,
}: {
  note: NoteRef
  /** Absolute folder the note path is relative to. */
  root?: string
  roles: MemoryRole[]
  linked: NoteRef[]
  onOpen: (absPath: string) => void
  onSelect: (rel: string) => void
  onClose: () => void
  className?: string
}) {
  const abs = root ? `${root.replace(/\/+$/, '')}/${note.rel}` : ''
  const [file, setFile] = useState<{ excerpt: string; modifiedAt?: string } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!abs) return
    let live = true
    setFile(null)
    setFailed(false)
    api
      .get<{ content: string; modifiedAt?: string }>(`/docs/file?path=${encodeURIComponent(abs)}`)
      .then(f => { if (live) setFile({ excerpt: noteExcerpt(f.content ?? ''), modifiedAt: f.modifiedAt }) })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [abs])

  const updated = friendlyDate(file?.modifiedAt)

  return (
    <aside
      aria-label={`About ${note.title}`}
      className={cn('flex min-h-0 flex-col gap-5 overflow-y-auto border-line-default bg-raised p-5', className)}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-heading font-semibold text-primary">{note.title}</h2>
          <p className="mt-1 flex items-center gap-1.5 text-caption text-secondary">
            <span className={cn('h-2 w-2 shrink-0 rounded-full', toneOf(note.kind).bg)} aria-hidden="true" />
            {kindName(note.kind)}
            {updated && <span>· updated {/^(Today|Yesterday)$/.test(updated) ? updated.toLowerCase() : updated}</span>}
          </p>
        </div>
        <IconButton label="Close details" size="sm" onClick={onClose}>
          <X className="h-4 w-4" aria-hidden="true" />
        </IconButton>
      </div>

      {file ? (
        file.excerpt ? <p className="text-body-sm text-primary">{file.excerpt}</p> : <p className="text-body-sm text-tertiary">This note has no text yet.</p>
      ) : failed ? (
        <p className="text-body-sm text-tertiary">This note could not be read.</p>
      ) : (
        <SkeletonText lines={3} />
      )}

      <section className="flex flex-col gap-2">
        <SectionLabel>Tags</SectionLabel>
        <div className="flex flex-wrap gap-1.5">
          <Badge>{folderTag(note.rel)}</Badge>
        </div>
      </section>

      {roles.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionLabel>Who can see it</SectionLabel>
          <ul className="flex flex-col">
            {roles.map(r => {
              const a = noteAccess(note.rel, r.grants)
              return (
                <li key={r.key} className="flex items-center justify-between gap-3 border-b border-line-default py-1.5 last:border-b-0">
                  <span className="truncate text-body-sm text-primary">{r.label}</span>
                  <span className={cn('shrink-0 text-body-sm', a === 'none' ? 'text-tertiary' : 'text-secondary')}>{ACCESS_LABEL[a]}</span>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {linked.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionLabel>Linked</SectionLabel>
          <ul className="flex flex-col gap-0.5">
            {linked.slice(0, 12).map(l => (
              <li key={l.rel}>
                <button
                  type="button"
                  onClick={() => onSelect(l.rel)}
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-body-sm text-primary transition-colors duration-fast hover:bg-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
                >
                  <span className={cn('h-2 w-2 shrink-0 rounded-full', toneOf(l.kind).bg)} aria-hidden="true" />
                  <span className="truncate">{l.title}</span>
                  <span className="shrink-0 text-caption text-tertiary">· {kindName(l.kind).toLowerCase()}</span>
                </button>
              </li>
            ))}
          </ul>
          {linked.length > 12 && <p className="text-caption text-tertiary">and {linked.length - 12} more</p>}
        </section>
      )}

      <div className="mt-auto flex gap-2 pt-1">
        <Button variant="primary" size="sm" disabled={!abs} onClick={() => onOpen(abs)}>
          Open note
        </Button>
      </div>
    </aside>
  )
}
