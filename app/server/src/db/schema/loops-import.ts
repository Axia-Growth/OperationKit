/**
 * Loop import runs (obj 902225, card 8 of docs/design/LOOPS.md, §12.2).
 *
 * One row per import proposal raised for a person to decide on. The proposal
 * is the dry run (`services/loops/import.ts buildImportProposal`) frozen at the
 * moment the ONE decision was raised, so what the person approves is exactly
 * what the apply creates. Additive table; nothing else is altered.
 *
 *   state  proposed  the decision is open
 *          applied   the person answered and the loops were created (result_json)
 *          declined  the person answered "no" (deny) or picked nothing
 *          failed    the apply could not run (loops switched off, …); result_json says why
 *
 * `proposal_json` quotes lines of the bots' old open-loops files, so the table
 * is in SCRUBBED_TABLES (db/write-scrubber.ts).
 */
import type Database from 'better-sqlite3'

export function initLoopImportSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_import_runs (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace            TEXT NOT NULL,
      owner_bot            TEXT NOT NULL,
      requested_by_user_id INTEGER,
      import_loop_id       INTEGER,
      kb_loop_id           INTEGER,
      decision_id          INTEGER,
      state                TEXT NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'applied', 'declined', 'failed')),
      proposal_json        TEXT NOT NULL,
      result_json          TEXT,
      created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      decided_at           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_loop_import_runs_decision ON loop_import_runs(decision_id);
    CREATE INDEX IF NOT EXISTS idx_loop_import_runs_ws_state ON loop_import_runs(workspace, state);
  `)
}
