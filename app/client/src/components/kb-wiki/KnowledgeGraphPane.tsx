import { useEffect, useMemo, useState } from 'react'
import { Skeleton } from '../ui'
import { WorkspaceGraph } from './WorkspaceGraph'
import { useKbResource } from '../../lib/kbResource'
import { MEMORY_GRAPH_STEP, kbAccessSpec, kbGraphSpec } from '../../lib/kbContextData'
import { MAX_GRAPH_PAGES } from '../../lib/kbWiki'
import { RolePicker } from '../memory/RolePicker'
import { NoteDetails, type NoteRef } from '../memory/NoteDetails'
import { hiddenFor, restrictedOf } from '../memory/memoryView'

/* KnowledgeGraphPane — Memory's default view (obj 902314, Calm redesign 6/9;
   first built as Context's graph, obj 900674): every note a dot, every link a
   line, with a "Viewing as" role filter. Notes the chosen role cannot open
   leave the graph with their links; notes some role here cannot open are
   drawn dashed. Clicking a dot opens its details beside the graph; "Open note"
   opens it in the editor. The roles and the folders each reaches come from
   GET /api/kb-wiki/graph/access — access follows folders on the server.

   Loads are bounded: the graph asks for the MEMORY_GRAPH_STEP best-connected
   notes first and "Show more pages" asks for the next step. */
export function KnowledgeGraphPane({
  workspace,
  onOpenPath,
  refreshKey = 0,
  viewAs,
  onViewAsChange,
}: {
  /** One workspace (Memory resolves 'all' to one before it gets here). */
  workspace: string
  /** Open an absolute page path in the editor. */
  onOpenPath: (absPath: string) => void
  refreshKey?: number
  /** The "Viewing as" role key, shared with the Tags and access view. */
  viewAs: string
  onViewAsChange: (key: string) => void
}) {
  const [limit, setLimit] = useState(MEMORY_GRAPH_STEP)
  const [selected, setSelected] = useState<string | null>(null)
  useEffect(() => { setSelected(null); setLimit(MEMORY_GRAPH_STEP) }, [workspace])

  const access = useKbResource(workspace ? kbAccessSpec(workspace) : null, { refreshKey })
  const roles = useMemo(() => access.data?.roles ?? [], [access.data])
  const role = roles.find(r => r.key === viewAs) ?? roles[0] ?? null
  // The same cached resource WorkspaceGraph draws from: the note paths, for the role filter and the details panel.
  const graph = useKbResource(workspace ? kbGraphSpec(workspace, limit) : null, { refreshKey })
  const rels = useMemo(() => (graph.data?.nodes ?? []).map(n => n.rel), [graph.data])
  const hidden = useMemo(() => hiddenFor(rels, role), [rels, role])
  const dashed = useMemo(() => restrictedOf(rels, roles), [rels, roles])

  const byRel = useMemo(() => new Map((graph.data?.nodes ?? []).map(n => [n.rel, n])), [graph.data])
  const note: NoteRef | null = selected && byRel.has(selected) && !hidden?.has(selected) ? byRel.get(selected)! : null
  const linked = useMemo<NoteRef[]>(() => {
    if (!note || !graph.data) return []
    const out: NoteRef[] = []
    for (const l of graph.data.links) {
      const other = l.a === note.rel ? l.b : l.b === note.rel ? l.a : null
      const n = other ? byRel.get(other) : undefined
      if (n && !hidden?.has(n.rel)) out.push(n)
    }
    return out.sort((a, b) => a.title.localeCompare(b.title))
  }, [note, graph.data, byRel, hidden])

  // Let the page shell paint first; the graph (thousands of SVG nodes, even
  // when drawn straight from the cache) mounts one frame later (obj 900867).
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setMounted(true))
    return () => cancelAnimationFrame(id)
  }, [])

  const restrictedShown = rels.filter(r => dashed.has(r) && !hidden?.has(r)).length

  return (
    // Phone: the graph keeps a usable height and the details sit below it (the
    // column scrolls); desktop: details are a side panel beside the graph.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
      <div className="flex min-h-[600px] min-w-0 shrink-0 flex-col gap-3 p-3 sm:p-5 lg:min-h-0 lg:flex-1 lg:shrink lg:overflow-y-auto">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          {roles.length > 0 ? (
            <RolePicker roles={roles} value={role?.key ?? ''} onChange={k => { onViewAsChange(k) }} />
          ) : access.loading ? (
            <Skeleton className="h-8 w-64" />
          ) : (
            <span />
          )}
          <span className="flex items-center gap-2 text-caption text-secondary">
            <span className="h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-dashed border-fg-2" aria-hidden="true" />
            Restricted notes are dashed
            {restrictedShown > 0 && <span className="text-tertiary">· {restrictedShown} here</span>}
          </span>
        </div>
        {role && hidden && (
          <p className="text-body-sm text-secondary" aria-live="polite">
            {role.label} can open {rels.length - hidden.size} of the {rels.length} notes drawn. The others and their links are left out.
          </p>
        )}
        {access.error && !access.data && (
          <p className="text-body-sm text-tertiary">Who can see what could not be loaded, so every note is shown.</p>
        )}
        {workspace && !mounted && (
          <div className="flex flex-col gap-3" aria-busy="true">
            <span className="sr-only">Loading the graph…</span>
            <Skeleton className="h-9 w-full sm:w-72" />
            <Skeleton className="h-[420px] w-full rounded-md sm:h-[560px]" />
          </div>
        )}
        {workspace && mounted && (
          <WorkspaceGraph
            workspace={workspace}
            fill
            refreshKey={refreshKey}
            limit={limit}
            hiddenRels={hidden}
            dashedRels={dashed}
            selectedRel={note?.rel ?? null}
            onSelectNote={n => setSelected(s => (s === n.rel ? null : n.rel))}
            onShowMore={limit < MAX_GRAPH_PAGES ? () => setLimit(l => Math.min(MAX_GRAPH_PAGES, l + MEMORY_GRAPH_STEP)) : undefined}
            onOpenNote={(rel, root) => { if (root) onOpenPath(`${root.replace(/\/+$/, '')}/${rel}`) }}
          />
        )}
      </div>
      {note && (
        <NoteDetails
          note={note}
          root={graph.data?.root}
          roles={roles}
          linked={linked}
          onOpen={onOpenPath}
          onSelect={rel => setSelected(rel)}
          onClose={() => setSelected(null)}
          className="shrink-0 border-t lg:w-80 lg:border-l lg:border-t-0"
        />
      )}
    </div>
  )
}
