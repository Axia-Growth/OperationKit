/**
 * Retire the old vault loop-closer routine (obj 902226, docs/design/LOOPS.md §2.A).
 *
 * `scripts/loop-closer-nudge.mjs` read the operator `loops/` folder and sent a
 * Telegram nudge. The script is deleted with the rest of the old loops features;
 * its routine (`loop-closer-nudge-operator`) is a DB row on the host, never seeded
 * from this repo. It is DISABLED here, not deleted, so its run history stays on
 * Jobs → Executions, and its pause reason says why and points at the design.
 *
 * Runs once per install (marker setting). An operator who turns the row back on
 * later is not overruled on the next boot (it would only fail: the script is gone).
 */
import type Database from 'better-sqlite3'

export const LOOP_CLOSER_ROUTINE = 'loop-closer-nudge-operator'
export const LOOP_CLOSER_SCRIPT = 'loop-closer-nudge.mjs'
export const LOOP_CLOSER_RETIRED_MARKER = 'loop_closer_routine_retired_v1'
export const LOOP_CLOSER_PAUSE_REASON =
  'Retired: the old loops features were removed (obj 902226). Loops now live on the Loops page; see docs/design/LOOPS.md §2.A. Kept disabled for its run history.'

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column)
}

/** Disable the routine (by name, or by a script_command that runs the deleted script). Returns the ids it changed. */
export function retireLoopCloserRoutineOnce(db: Database.Database, now: Date = new Date()): number[] {
  if (!hasTable(db, 'settings') || !hasTable(db, 'routines')) return []
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(LOOP_CLOSER_RETIRED_MARKER)) return []
  return db.transaction(() => {
    const byScript = hasColumn(db, 'routines', 'script_command')
    const rows = db.prepare(
      `SELECT id FROM routines WHERE name = ?${byScript ? " OR instr(COALESCE(script_command, ''), ?) > 0" : ''}`,
    ).all(...(byScript ? [LOOP_CLOSER_ROUTINE, LOOP_CLOSER_SCRIPT] : [LOOP_CLOSER_ROUTINE])) as Array<{ id: number }>
    const ids = rows.map(r => r.id)
    if (ids.length) {
      const pause = hasColumn(db, 'routines', 'auto_pause_reason') && hasColumn(db, 'routines', 'auto_paused_at')
      const set = pause ? 'enabled = 0, auto_paused_at = ?, auto_pause_reason = ?' : 'enabled = 0'
      const stmt = db.prepare(`UPDATE routines SET ${set} WHERE id = ?`)
      for (const id of ids) {
        if (pause) stmt.run(now.toISOString(), LOOP_CLOSER_PAUSE_REASON, id)
        else stmt.run(id)
      }
    }
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(LOOP_CLOSER_RETIRED_MARKER, ids.length ? `disabled:${ids.join(',')}` : 'none')
    return ids
  })()
}
