/**
 * Constraint-preserving rebuild of the `objectives` table.
 *
 * SQLite cannot ALTER a CHECK constraint, so changing one means recreating the
 * table and copying every row. The status-CHECK migration in db/index.ts and the
 * agent-registry migration (which DROPs the `agent_context` CHECK) share this.
 *
 * Since obj 902488 (audit F24) it goes through `rebuildTableWithOverrides`
 * (db/table-rebuild.ts): the new table is derived from the STORED CREATE TABLE
 * text, so every column's `REFERENCES` / `CHECK` / `DEFAULT` survives (the old
 * `PRAGMA table_info` rebuild stripped `parent_id`, `created_by` and
 * `assigned_user_id` foreign keys), it runs in ONE transaction with foreign keys
 * off (the DROP no longer cascades into child tables), and all indexes, triggers
 * and the `sqlite_sequence` counter are restored.
 */
import type Database from 'better-sqlite3'
import { rebuildTableWithOverrides } from '../table-rebuild.js'

export interface RebuildOverrides {
  /** Column name → full column definition to emit instead of the stored one.
   *  Omit a column to keep its stored definition verbatim. */
  [column: string]: string
}

/**
 * Rebuild `objectives`, replacing the definitions of the columns named in
 * `overrides` and removing every CHECK on the columns in `stripChecks`. Every
 * other column and table constraint passes through unchanged. Returns false
 * (nothing changed) when it cannot run safely: inside an open transaction with
 * foreign keys on.
 */
export function rebuildObjectivesTable(
  db: Database.Database,
  overrides: RebuildOverrides,
  opts: { stripChecks?: string[] } = {},
): boolean {
  return rebuildTableWithOverrides(db, 'objectives', { overrides, stripChecks: opts.stripChecks })
}
