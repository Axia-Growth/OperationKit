/**
 * Shared SQLite micro-helpers (audit F20, obj 902484).
 *
 * Pure utility module — accepts a `Database` handle and never imports
 * `db/index.ts`, so schema and pure service modules keep a cycle-free graph.
 */
import type Database from 'better-sqlite3'

/**
 * True when a table (or view when `includeViews` is set) exists in `db`.
 * Never throws (returns false on closed or unreadable handles).
 */
export function tableExists(
  db: Database.Database,
  name: string,
  opts?: { includeViews?: boolean },
): boolean {
  try {
    const sql = opts?.includeViews
      ? "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?"
      : "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
    return !!db.prepare(sql).get(name)
  } catch {
    return false
  }
}

/**
 * Format a JS Date or epoch-ms timestamp in SQLite's `datetime('now')` UTC text
 * format: `YYYY-MM-DD HH:MM:SS`.
 */
export function sqlTime(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input
  return d.toISOString().replace('T', ' ').slice(0, 19)
}
