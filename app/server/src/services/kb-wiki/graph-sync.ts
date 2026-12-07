import fs from 'fs'
import path from 'path'
import { getDb } from '../../db/index.js'
import { getWorkspaceSlugs } from '../workspaces.js'
import { workspaceKbRoot } from '../doc-ingest/kb-paths.js'
import {
  ensureGraphSchema,
  graphCacheGeneration,
  graphCounts,
  graphExcludes,
  reindexGraphFile,
  syncGraph,
  type FileReindexResult,
  type GraphSyncResult,
} from './graph.js'
import type { VaultScanOptions } from './vault-scan.js'

/**
 * Glue between the link graph and the installed workspaces (obj 900815):
 * which folder each workspace's graph reads, which nested folders belong to
 * someone else, and the incremental reindex every write path calls.
 */

function kbRoots(): Array<{ workspace: string; root: string }> {
  const out: Array<{ workspace: string; root: string }> = []
  for (const ws of getWorkspaceSlugs({ includeArchived: true })) {
    try { out.push({ workspace: ws, root: path.resolve(workspaceKbRoot(ws)) }) } catch { /* bad slug */ }
  }
  return out
}

const inside = (child: string, parent: string) => child.startsWith(`${parent}${path.sep}`)

/** Real path when it exists (a symlinked vault), else the resolved path. */
function real(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

/** The workspace whose knowledge base lives at `kbRoot`, if any. */
export function workspaceForKbRoot(kbRoot: string): string | null {
  const want = path.resolve(kbRoot)
  return kbRoots().find(r => r.root === want)?.workspace ?? null
}

/**
 * Scan options for one workspace's graph: another workspace's knowledge
 * folder nested INSIDE this one is never walked, so one workspace's graph can
 * never show another's pages (per-workspace scoping), whatever the folder layout.
 */
export function graphScanOptions(workspace: string): VaultScanOptions {
  let root: string
  try { root = path.resolve(workspaceKbRoot(workspace)) } catch { return {} }
  const skipAbs = kbRoots().filter(r => r.workspace !== workspace && inside(r.root, root)).map(r => r.root)
  return skipAbs.length ? { skipAbs } : {}
}

interface SyncedWorkspaceState {
  root: string
  excludesKey: string
  skipKey: string
  cacheGen: number
  dirtyGen: number
}

const syncedState = new Map<string, SyncedWorkspaceState>()
const workspaceDirtyGen = new Map<string, number>()

function dirtyGenOf(workspace: string): number {
  return workspaceDirtyGen.get(workspace) ?? 0
}

/**
 * Mark one workspace (or all workspaces) stale so the next read re-checks disk.
 * Called by `noteKbChanged` on writes and by the 15-minute reconcile tick so
 * read endpoints do not re-stat the whole vault on every request.
 */
export function invalidateGraphSync(workspace?: string): void {
  if (workspace) {
    workspaceDirtyGen.set(workspace, dirtyGenOf(workspace) + 1)
    syncedState.delete(workspace)
  } else {
    for (const ws of new Set([...syncedState.keys(), ...workspaceDirtyGen.keys()])) {
      workspaceDirtyGen.set(ws, dirtyGenOf(ws) + 1)
    }
    syncedState.clear()
  }
}

/** Mark the workspace(s) owning any of `absPaths` stale immediately on write. Never throws. */
export function invalidateGraphSyncForPaths(absPaths: readonly string[]): void {
  try {
    const roots = kbRoots().map(r => ({ ...r, real: real(r.root) }))
    const hit = new Set<string>()
    for (const p of absPaths) {
      if (!p) continue
      const abs = path.join(real(path.dirname(path.resolve(p))), path.basename(p))
      const owner = roots
        .filter(r => abs === r.real || inside(abs, r.real))
        .sort((a, b) => b.real.length - a.real.length)[0]
      if (owner) hit.add(owner.workspace)
    }
    for (const ws of hit) invalidateGraphSync(ws)
  } catch { /* DB not initialized or workspace lookup unavailable */ }
}

/** Diagnostics / tests: true when `workspace` is currently marked fresh in memory. */
export function isWorkspaceGraphFresh(workspace: string): boolean {
  return syncedState.has(workspace)
}

/**
 * Bring one workspace's graph tables up to date with its files. Skips the
 * filesystem walk when the workspace is already synced and has not been
 * invalidated since (unless `force: true`).
 */
export function syncWorkspaceGraph(workspace: string, opts: { force?: boolean } = {}): GraphSyncResult {
  const db = getDb()
  const root = path.resolve(workspaceKbRoot(workspace))
  const scan = graphScanOptions(workspace)
  const excludes = graphExcludes(db)
  const excludesKey = excludes.join(',')
  const skipKey = [...(scan.skipAbs ?? [])].sort().join(',')
  const cacheGen = graphCacheGeneration()
  const dirtyGen = dirtyGenOf(workspace)

  if (!opts.force) {
    const prev = syncedState.get(workspace)
    if (
      prev &&
      prev.root === root &&
      prev.excludesKey === excludesKey &&
      prev.skipKey === skipKey &&
      prev.cacheGen === cacheGen &&
      prev.dirtyGen === dirtyGen
    ) {
      ensureGraphSchema(db)
      const row = db.prepare('SELECT kb_root FROM kb_graph_state WHERE workspace = ?').get(workspace) as { kb_root: string } | undefined
      if (row && row.kb_root === root) {
        return { rebuilt: false, ...graphCounts(db, workspace), reread: 0 }
      }
    }
  }

  const res = syncGraph(db, workspace, root, { ...scan, excludes, ...opts })
  if (dirtyGenOf(workspace) === dirtyGen) {
    syncedState.set(workspace, { root, excludesKey, skipKey, cacheGen, dirtyGen })
  }
  return res
}

/**
 * A markdown file at `absPath` was just written or deleted. Reindex it in the
 * graph of the ONE workspace whose knowledge folder holds it (the deepest
 * match, so a nested workspace owns its own files). No-op for a path outside
 * every knowledge folder. Never throws: the file is the source of truth and
 * the next graph read catches up from the signature anyway.
 */
export function noteKbFileWritten(absPath: string): (FileReindexResult & { workspace: string }) | null {
  try {
    if (!absPath.toLowerCase().endsWith('.md')) return null
    // The file may just have been deleted: canonicalise its folder, keep its name.
    const abs = path.join(real(path.dirname(path.resolve(absPath))), path.basename(absPath))
    const owner = kbRoots()
      .map(r => ({ ...r, real: real(r.root) }))
      .filter(r => inside(abs, r.real))
      .sort((a, b) => b.real.length - a.real.length)[0]
    if (!owner) return null
    const rel = path.relative(owner.real, abs).split(path.sep).join('/')
    const db = getDb()
    const scan = graphScanOptions(owner.workspace)
    const excludes = graphExcludes(db)
    const dirtyGen = dirtyGenOf(owner.workspace)
    const r = reindexGraphFile(db, owner.workspace, owner.root, rel, { ...scan, excludes })
    if (r.mode !== 'skipped' && dirtyGenOf(owner.workspace) === dirtyGen) {
      syncedState.set(owner.workspace, {
        root: path.resolve(owner.root),
        excludesKey: excludes.join(','),
        skipKey: [...(scan.skipAbs ?? [])].sort().join(','),
        cacheGen: graphCacheGeneration(),
        dirtyGen,
      })
    }
    return { ...r, workspace: owner.workspace }
  } catch (err) {
    console.warn(`[kb-graph] reindex after write failed: ${(err as Error).message}`)
    return null
  }
}
