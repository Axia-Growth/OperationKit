import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'

export interface WorkspaceRecord {
  slug: string
  name: string
  short_label: string | null
  badge_color: string | null
  vault_path: string | null
  doc_read_roots: string[]
  doc_write_roots: string[]
  default_agent_pool: string[]
  archived: boolean
  /** Slug this workspace was folded into by workspace-merge (obj 900667), or null. */
  merged_into?: string | null
  /**
   * obj 900870: set when the owner deleted this (already archived) workspace.
   * A soft-delete — nothing else is removed; the row only leaves the admin
   * archived list. null = not deleted.
   */
  deleted_at?: string | null
  /** obj 904925: workspace charter (services/workspace-charter.ts). null = not set. */
  charter_owns?: string | null
  charter_never_touches?: string | null
  charter_source_of_truth?: string | null
  sort_order: number
  created_at: string
  updated_at: string
}

interface WorkspaceRow {
  slug: string
  name: string
  short_label: string | null
  badge_color: string | null
  vault_path: string | null
  doc_read_roots: string
  doc_write_roots: string
  default_agent_pool: string
  archived: number
  merged_into?: string | null
  deleted_at?: string | null
  charter_owns?: string | null
  charter_never_touches?: string | null
  charter_source_of_truth?: string | null
  sort_order: number
  created_at: string
  updated_at: string
}

let cache: Map<string, WorkspaceRecord> | null = null

function parseJsonArray(value: string | null): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : []
  } catch {
    return []
  }
}

function rowToRecord(row: WorkspaceRow): WorkspaceRecord {
  return {
    slug: row.slug,
    name: row.name,
    short_label: row.short_label,
    badge_color: row.badge_color,
    vault_path: row.vault_path,
    doc_read_roots: parseJsonArray(row.doc_read_roots),
    doc_write_roots: parseJsonArray(row.doc_write_roots),
    default_agent_pool: parseJsonArray(row.default_agent_pool),
    archived: !!row.archived,
    merged_into: row.merged_into ?? null,
    deleted_at: row.deleted_at ?? null,
    charter_owns: row.charter_owns || null,
    charter_never_touches: row.charter_never_touches || null,
    charter_source_of_truth: row.charter_source_of_truth || null,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function loadCache(): Map<string, WorkspaceRecord> {
  if (cache) return cache
  const rows = getDb()
    .prepare('SELECT * FROM workspaces ORDER BY sort_order, slug')
    .all() as WorkspaceRow[]
  cache = new Map(rows.map(r => [r.slug, rowToRecord(r)]))
  return cache
}

export function invalidateWorkspacesCache(): void {
  cache = null
}

/**
 * Workspaces for display. Archived rows only with `includeArchived`; deleted
 * rows (obj 900870 — always also archived) only with `includeDeleted`, so the
 * admin list stops showing a workspace the owner deleted.
 */
export function listWorkspaces(
  opts: { includeArchived?: boolean; includeDeleted?: boolean } = {},
): WorkspaceRecord[] {
  return Array.from(loadCache().values()).filter(w => {
    if (w.deleted_at && !opts.includeDeleted) return false
    if (w.archived && !opts.includeArchived) return false
    return true
  })
}

export function getWorkspace(slug: string): WorkspaceRecord | undefined {
  return loadCache().get(slug)
}

/**
 * Follow `workspaces.merged_into` to the live workspace (obj 900667).
 *
 * After `workspace-merge --from example --to your-org`, `example` is an archived
 * tombstone. Anything that still names it — a hard-coded `|| 'example'` fallback,
 * a routine template, a host script posting `workspace: 'example'` — must write to
 * `your-org`, or the retired org slowly fills back up. Slugs that were never
 * merged (or are unknown) come back unchanged, so an install that never ran a
 * merge behaves exactly as before. Cycle-safe.
 */
export function canonicalWorkspaceSlug(slug: string): string {
  const seen = new Set<string>([slug])
  let cur = slug
  for (;;) {
    const next = loadCache().get(cur)?.merged_into
    if (!next || seen.has(next)) return cur
    seen.add(next)
    cur = next
  }
}

/** The historical hard-coded fallback slug. Never write it directly — use `defaultWorkspaceSlug()`. */
export const LEGACY_DEFAULT_WORKSPACE = 'example'

/**
 * The workspace a write lands in when the caller named none. Historically the
 * literal `'example'`; now that slug resolved through `canonicalWorkspaceSlug`, so
 * it is `your-org` once the merge has run and still `'example'` otherwise.
 */
export function defaultWorkspaceSlug(): string {
  try {
    return canonicalWorkspaceSlug(LEGACY_DEFAULT_WORKSPACE)
  } catch {
    // No DB available (pure unit tests) — keep the historical value.
    return LEGACY_DEFAULT_WORKSPACE
  }
}

/** `slug` resolved through any merge, or the default when empty. */
export function resolveWriteWorkspace(slug: string | null | undefined): string {
  const s = typeof slug === 'string' ? slug.trim() : ''
  if (!s) return defaultWorkspaceSlug()
  try {
    return canonicalWorkspaceSlug(s)
  } catch {
    return s
  }
}

export function workspaceExists(slug: string): boolean {
  return loadCache().has(slug)
}

export function getWorkspaceSlugs(opts: { includeArchived?: boolean } = {}): string[] {
  // A deleted workspace is a subset of archived (obj 900870). Internal callers
  // that ask for archived slugs (doc-path attribution, graph sync) still get
  // it, so old cards and docs keep resolving to their original workspace.
  return listWorkspaces({ ...opts, includeDeleted: !!opts.includeArchived }).map(w => w.slug)
}

export function getDocRoots(slug: string): { read: string[]; write: string[] } {
  const ws = getWorkspace(slug)
  if (!ws) return { read: [], write: [] }
  return { read: ws.doc_read_roots, write: ws.doc_write_roots }
}

export interface UpsertWorkspaceInput {
  slug: string
  name: string
  short_label?: string | null
  badge_color?: string | null
  vault_path?: string | null
  doc_read_roots?: string[]
  doc_write_roots?: string[]
  default_agent_pool?: string[]
  sort_order?: number
  archived?: boolean
  /** obj 904925: charter fields; `null` clears one, `undefined` leaves it as it is. */
  charter_owns?: string | null
  charter_never_touches?: string | null
  charter_source_of_truth?: string | null
}

export function createWorkspace(input: UpsertWorkspaceInput): WorkspaceRecord {
  const db = getDb()
  db.prepare(
    `INSERT INTO workspaces
       (slug, name, short_label, badge_color, vault_path,
        doc_read_roots, doc_write_roots, default_agent_pool,
        sort_order, archived, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(
    input.slug,
    input.name,
    input.short_label ?? null,
    input.badge_color ?? null,
    input.vault_path ?? null,
    JSON.stringify(input.doc_read_roots ?? []),
    JSON.stringify(input.doc_write_roots ?? []),
    JSON.stringify(input.default_agent_pool ?? []),
    input.sort_order ?? 0,
    input.archived ? 1 : 0,
  )
  invalidateWorkspacesCache()
  const ws = getWorkspace(input.slug)
  if (!ws) throw new Error('Workspace insert returned no row')
  return ws
}

export function updateWorkspace(slug: string, patch: Partial<UpsertWorkspaceInput>): WorkspaceRecord | undefined {
  const existing = getWorkspace(slug)
  if (!existing) return undefined
  const merged: WorkspaceRecord = {
    ...existing,
    name: patch.name ?? existing.name,
    short_label: patch.short_label === undefined ? existing.short_label : patch.short_label,
    badge_color: patch.badge_color === undefined ? existing.badge_color : patch.badge_color,
    vault_path: patch.vault_path === undefined ? existing.vault_path : patch.vault_path,
    doc_read_roots: patch.doc_read_roots ?? existing.doc_read_roots,
    doc_write_roots: patch.doc_write_roots ?? existing.doc_write_roots,
    default_agent_pool: patch.default_agent_pool ?? existing.default_agent_pool,
    sort_order: patch.sort_order ?? existing.sort_order,
    archived: patch.archived ?? existing.archived,
    charter_owns: patch.charter_owns === undefined ? existing.charter_owns ?? null : patch.charter_owns,
    charter_never_touches: patch.charter_never_touches === undefined ? existing.charter_never_touches ?? null : patch.charter_never_touches,
    charter_source_of_truth: patch.charter_source_of_truth === undefined ? existing.charter_source_of_truth ?? null : patch.charter_source_of_truth,
  }
  getDb().prepare(
    `UPDATE workspaces SET
       name = ?, short_label = ?, badge_color = ?, vault_path = ?,
       doc_read_roots = ?, doc_write_roots = ?, default_agent_pool = ?,
       sort_order = ?, archived = ?,
       charter_owns = ?, charter_never_touches = ?, charter_source_of_truth = ?,
       updated_at = datetime('now')
     WHERE slug = ?`
  ).run(
    merged.name,
    merged.short_label,
    merged.badge_color,
    merged.vault_path,
    JSON.stringify(merged.doc_read_roots),
    JSON.stringify(merged.doc_write_roots),
    JSON.stringify(merged.default_agent_pool),
    merged.sort_order,
    merged.archived ? 1 : 0,
    merged.charter_owns ?? null,
    merged.charter_never_touches ?? null,
    merged.charter_source_of_truth ?? null,
    slug,
  )
  invalidateWorkspacesCache()
  return getWorkspace(slug)
}

export function archiveWorkspace(slug: string): boolean {
  const result = getDb()
    .prepare("UPDATE workspaces SET archived = 1, updated_at = datetime('now') WHERE slug = ?")
    .run(slug)
  invalidateWorkspacesCache()
  return result.changes > 0
}

export type SoftDeleteResult =
  | { ok: true; workspace: WorkspaceRecord }
  | { ok: false; reason: 'not_found' | 'not_archived' | 'already_deleted' }

/**
 * Delete an ARCHIVED workspace (obj 900870) so it leaves the archived list.
 *
 * Soft-delete on purpose: only `deleted_at`/`deleted_by` are set. The row
 * stays (so `merged_into` redirects and old cards keep resolving), and NO
 * cards, secrets (workspace-scoped or Shared), repos, integrations, members or
 * other workspaces are touched. An active workspace is refused — archive it
 * first. Reversible with `undeleteWorkspace`.
 */
export function softDeleteArchivedWorkspace(slug: string, userId: number | null): SoftDeleteResult {
  const existing = getWorkspace(slug)
  if (!existing) return { ok: false, reason: 'not_found' }
  if (existing.deleted_at) return { ok: false, reason: 'already_deleted' }
  if (!existing.archived) return { ok: false, reason: 'not_archived' }
  // The archived = 1 guard is repeated in SQL so a concurrent restore cannot
  // race this into deleting an active workspace.
  const result = getDb()
    .prepare(
      `UPDATE workspaces SET deleted_at = datetime('now'), deleted_by = ?, updated_at = datetime('now')
       WHERE slug = ? AND archived = 1 AND deleted_at IS NULL`,
    )
    .run(userId, slug)
  invalidateWorkspacesCache()
  if (result.changes === 0) return { ok: false, reason: 'not_archived' }
  return { ok: true, workspace: getWorkspace(slug)! }
}

/** Undo `softDeleteArchivedWorkspace`: the workspace returns to the archived list (still archived). */
export function undeleteWorkspace(slug: string): WorkspaceRecord | undefined {
  const result = getDb()
    .prepare(
      `UPDATE workspaces SET deleted_at = NULL, deleted_by = NULL, updated_at = datetime('now')
       WHERE slug = ? AND deleted_at IS NOT NULL`,
    )
    .run(slug)
  invalidateWorkspacesCache()
  return result.changes > 0 ? getWorkspace(slug) : undefined
}

/**
 * `canonicalWorkspaceSlug` against an explicit handle, uncached (obj 900667).
 * For code that runs during schema init or already holds its own `db`, where
 * the module cache may not be safe to populate yet. Unknown slugs, a missing
 * table/column, or a cycle all return the input unchanged.
 */
export function canonicalWorkspaceSlugIn(
  db: Pick<Database.Database, "prepare">,
  slug: string,
): string {
  try {
    const stmt = db.prepare('SELECT merged_into FROM workspaces WHERE slug = ?')
    const seen = new Set<string>([slug])
    let cur = slug
    for (;;) {
      const next = (stmt.get(cur) as { merged_into?: string | null } | undefined)?.merged_into
      if (!next || seen.has(next)) return cur
      seen.add(next)
      cur = next
    }
  } catch {
    return slug
  }
}

/** `resolveWriteWorkspace` against an explicit handle, uncached. */
export function resolveWorkspaceIn(
  db: Pick<Database.Database, "prepare">,
  slug: string | null | undefined,
): string {
  const s = typeof slug === 'string' ? slug.trim() : ''
  return canonicalWorkspaceSlugIn(db, s || LEGACY_DEFAULT_WORKSPACE)
}
