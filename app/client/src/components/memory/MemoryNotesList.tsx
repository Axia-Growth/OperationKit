import { useEffect, useRef, useState } from 'react'
import { FileText } from 'lucide-react'
import { Alert, Button, EmptyState, SearchInput, SkeletonText, TableHeaderRow, TableRow } from '../ui'
import { loadMemoryNotes, type MemoryNotesPage } from '../../lib/kbContextData'
import { folderTag, friendlyDate } from './memoryView'

const PAGE = 50
const COLUMNS = 'minmax(0,3fr) minmax(0,1fr) 96px'

/* MemoryNotesList — the notes list kept as Memory's second view (obj 902314,
   Figma 122:8007): one workspace's notes, newest first, from the graph index,
   PAGE at a time ("Show more"), with a search box that matches titles and
   paths. A row opens the note in the editor. */
export function MemoryNotesList({
  workspace,
  onOpen,
  refreshKey = 0,
}: {
  workspace: string
  onOpen: (absPath: string) => void
  refreshKey?: number
}) {
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<MemoryNotesPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)

  // Debounce typing: ask once the person stops for a moment.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q), 250)
    return () => clearTimeout(t)
  }, [q])

  const load = (offset: number) => {
    if (!workspace) return
    const my = ++seq.current
    setLoading(true)
    setError(null)
    loadMemoryNotes(workspace, { q: query, offset, limit: PAGE })
      .then(r => {
        if (my !== seq.current) return
        setPage(prev => (offset > 0 && prev ? { ...r, notes: [...prev.notes, ...r.notes] } : r))
      })
      .catch(e => { if (my === seq.current) setError(e instanceof Error ? e.message : 'Could not load the notes.') })
      .finally(() => { if (my === seq.current) setLoading(false) })
  }

  useEffect(() => { setPage(null); load(0) }, [workspace, query, refreshKey])

  const open = (rel: string) => {
    if (page?.root) onOpen(`${page.root.replace(/\/+$/, '')}/${rel}`)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-5 [&>*]:shrink-0">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder="Search notes"
          aria-label="Search notes by title"
          wrapClassName="w-full sm:w-80"
        />
        {page && (
          <span className="text-caption text-secondary" aria-live="polite">
            {query ? `${page.total} match${page.total === 1 ? '' : 'es'}` : `${page.total} note${page.total === 1 ? '' : 's'}`}
          </span>
        )}
      </div>

      {error && !page && <Alert tone="alarm" title="Couldn't load the notes">{error}</Alert>}
      {!page && loading && <div aria-busy="true"><span className="sr-only">Loading notes…</span><SkeletonText lines={8} /></div>}

      {page && page.notes.length === 0 && (
        <EmptyState
          compact
          icon={<FileText className="h-5 w-5" aria-hidden="true" />}
          title={query ? 'No notes match' : 'No notes yet'}
          description={query ? 'Try fewer words, or part of the file name.' : 'Notes appear here once pages are saved or imported into this workspace.'}
        />
      )}

      {page && page.notes.length > 0 && (
        <div role="table" aria-label="Notes" aria-rowcount={page.total + 1} className="rounded-lg border border-line-default">
          <TableHeaderRow columns={COLUMNS} cells={['Note', 'Tag', 'Updated']} />
          <div role="rowgroup">
            {page.notes.map(n => (
              <TableRow
                key={n.rel}
                columns={COLUMNS}
                onSelect={() => open(n.rel)}
                cells={[n.title, folderTag(n.rel), friendlyDate(n.updated) || '—']}
              />
            ))}
          </div>
        </div>
      )}

      {page && page.notes.length < page.total && (
        <div>
          <Button size="sm" variant="secondary" loading={loading} onClick={() => load(page.notes.length)}>
            Show more
          </Button>
        </div>
      )}
    </div>
  )
}
