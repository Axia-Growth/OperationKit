/* Context's data, as cached resources (obj 900867).

   The page tree, the "is file import on" flag and each workspace's graph are
   KbResourceSpecs: rendered from the per-user cache first, revalidated in the
   background (lib/kbResource.ts). `prefetchContextData()` warms all of it when
   the pointer reaches the Context nav link (components/contextPrefetch.ts adds
   the page's code), so even a first visit starts with its data in flight. */
import { api } from './api'
import { readKbCache, writeKbCache } from './kbCache'
import { memoryOpensOnGraph } from './memoryViewPref'
import { prefetchKb, type KbResourceSpec } from './kbResource'
import type { WorkspaceGraphResponse } from './kbWiki'
import type { MemoryAccessResponse } from '../../../shared/memory-access'
import { wikiApi, wsQuery } from '../components/kb-wiki/wikiApi'

export interface KbTreeNode {
  name: string
  path: string
  type: 'dir' | 'file'
  children?: KbTreeNode[]
}

export interface KnowledgeFolder {
  path: string
  label: string
}

/** GET /api/docs/tree — the one knowledge base (obj 720348); there is no source picker. */
export interface KbTreeResponse {
  root: string
  folders?: KnowledgeFolder[]
  writeRoots: string[]
  tree: KbTreeNode[]
}

export const KB_TREE: KbResourceSpec<KbTreeResponse> = {
  key: 'docs-tree',
  load: () => api.get<KbTreeResponse>('/docs/tree'),
}

/** Whether the knowledge-import starter pack is on (it also gates the Graph view). */
export const KB_IMPORT_ENABLED: KbResourceSpec<boolean> = {
  key: 'kb-import-enabled',
  load: () =>
    fetch('/api/kb-ingest/enabled', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : { pack_enabled: false }))
      .then((b: { pack_enabled?: unknown }) => b.pack_enabled === true),
}

/**
 * One workspace's graph. `limit` (obj 902314) asks for only the N best-connected
 * pages, so Memory never loads a whole big knowledge base at once; without it
 * the server's own cap applies (the old key, so existing caches still hit).
 */
export function kbGraphSpec(workspace: string, limit?: number): KbResourceSpec<WorkspaceGraphResponse> {
  const lim = limit && limit > 0 ? Math.floor(limit) : 0
  return {
    key: lim ? `graph:${workspace}:${lim}` : `graph:${workspace}`,
    load: () => wikiApi<WorkspaceGraphResponse>(`/graph?${wsQuery(workspace)}${lim ? `&limit=${lim}` : ''}`),
  }
}

/** Pages Memory's graph draws first, and how many more each "Show more" adds (obj 902314). */
export const MEMORY_GRAPH_STEP = 400

/** Who can see what in one workspace's knowledge folder (GET /api/kb-wiki/graph/access, obj 902314). */
export function kbAccessSpec(workspace: string): KbResourceSpec<MemoryAccessResponse> {
  return { key: `access:${workspace}`, load: () => wikiApi<MemoryAccessResponse>(`/graph/access?${wsQuery(workspace)}`) }
}

/** One page of a workspace's notes, newest first (GET /api/kb-wiki/notes, obj 902314). */
export interface MemoryNotesPage {
  root?: string
  notes: Array<{ rel: string; title: string; kind: string; summary: string; updated: string | null }>
  total: number
  offset: number
  limit: number
}
export function loadMemoryNotes(workspace: string, opts: { q?: string; offset?: number; limit?: number } = {}): Promise<MemoryNotesPage> {
  const qs = new URLSearchParams({ workspace })
  if (opts.q?.trim()) qs.set('q', opts.q.trim())
  if (opts.offset) qs.set('offset', String(opts.offset))
  qs.set('limit', String(opts.limit ?? 50))
  return wikiApi<MemoryNotesPage>(`/notes?${qs.toString()}`)
}

// ── The graph's last workspace and layout ────────────────────────────────────

const LAST_GRAPH_WORKSPACE = 'graph-last-workspace'

/** The workspace whose graph was shown last — lets a return visit start the graph before the workspace list loads. */
export function lastGraphWorkspace(): string {
  const v = readKbCache<string>(LAST_GRAPH_WORKSPACE)?.value
  return typeof v === 'string' ? v : ''
}

export function rememberGraphWorkspace(ws: string): void {
  if (ws && lastGraphWorkspace() !== ws) writeKbCache(LAST_GRAPH_WORKSPACE, ws)
}

/** A finished layout: the graph signature it belongs to and every page's position. */
export interface SavedLayout {
  sig: string
  pos: Record<string, [number, number]>
}

const layoutKey = (ws: string) => `layout:${ws}`

export function savedLayout(ws: string): SavedLayout | null {
  const v = readKbCache<SavedLayout>(layoutKey(ws))?.value
  return v && typeof v.sig === 'string' && v.pos && typeof v.pos === 'object' ? v : null
}

export function saveLayout(ws: string, layout: SavedLayout): void {
  writeKbCache(layoutKey(ws), layout)
}

// ── Prefetch ─────────────────────────────────────────────────────────────────

/**
 * Hover / focus / touch on the Context link: fetch the page's tree, the import
 * flag and, when Memory will open on the graph, the last-shown workspace's graph
 * in parallel. Anything fetched in the
 * last 15 s is not asked for again. The page's CODE is warmed by
 * components/contextPrefetch.ts: this lib module must not import the page it
 * feeds (that lazy import made a 9-file import cycle; obj 902489, audit F25).
 */
export function prefetchContextData(): void {
  void prefetchKb(KB_TREE)
  void prefetchKb(KB_IMPORT_ENABLED)
  // The graph is fetched ahead only when the page will open on it (obj 904937: Memory opens on the notes list).
  const ws = memoryOpensOnGraph() ? lastGraphWorkspace() : ''
  if (ws) void prefetchKb(kbGraphSpec(ws, MEMORY_GRAPH_STEP))
}
