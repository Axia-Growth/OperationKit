/**
 * Full Auto (obj 901865) — the switch itself, with no other dependency so the
 * grant rule (services/delegated-approvals.ts) can read it without an import
 * cycle. Everything else about Full Auto lives in services/full-auto.ts.
 *
 * One row per (workspace, bot chat slug) in `bot_full_auto`; no row (or no
 * table) = OFF. Every read fails CLOSED: a read error is "off", never "on".
 * Full Auto is per bot: there is no workspace-wide "on" anywhere.
 */
import type Database from 'better-sqlite3'

const norm = (v: unknown): string => String(v ?? '').trim()
const slugOf = (v: unknown): string => norm(v).toLowerCase()

/** Is Full Auto on for exactly this bot in exactly this workspace? Off when unknown. */
export function isFullAutoOn(db: Database.Database, workspace: string | null | undefined, slug: string | null | undefined): boolean {
  const ws = norm(workspace)
  const s = slugOf(slug)
  if (!ws || !s) return false
  try {
    const row = db.prepare('SELECT enabled FROM bot_full_auto WHERE workspace = ? AND slug = ?').get(ws, s) as { enabled: number } | undefined
    return Number(row?.enabled ?? 0) === 1
  } catch {
    return false
  }
}

/** Is Full Auto on in this workspace for ANY of these bot slugs (a card's owner may answer to several)? */
export function isFullAutoOnForAny(db: Database.Database, workspace: string | null | undefined, slugs: readonly (string | null | undefined)[]): boolean {
  return slugs.some(s => isFullAutoOn(db, workspace, s))
}

/** Chat slugs with Full Auto on in ONE workspace (lower-case; empty when none / no table). */
export function fullAutoBotSlugs(db: Database.Database, workspace: string | null | undefined): string[] {
  const ws = norm(workspace)
  if (!ws) return []
  try {
    return (db.prepare('SELECT slug FROM bot_full_auto WHERE workspace = ? AND enabled = 1 ORDER BY slug').all(ws) as { slug: string }[]).map(r => r.slug)
  } catch {
    return []
  }
}

/** Every (workspace, bot) pair with Full Auto on (empty when none, or when the table is missing). */
export function fullAutoPairs(db: Database.Database): { workspace: string; slug: string }[] {
  try {
    return db.prepare('SELECT workspace, slug FROM bot_full_auto WHERE enabled = 1 ORDER BY workspace, slug').all() as { workspace: string; slug: string }[]
  } catch {
    return []
  }
}
