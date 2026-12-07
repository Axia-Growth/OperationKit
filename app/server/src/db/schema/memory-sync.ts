/**
 * Bookkeeping for the nightly pointer pass over the event log (obj 902188,
 * docs/design/EVENT-LOG-MEMORY.md §11) in the MAIN database. Additive CREATE
 * TABLE only; nothing here is read by anything but services/memory-log/consolidate.ts.
 *
 *   memory_sync_cursors  one row per (workspace, bot): the last event id of that
 *                        workspace's memory file the bot's notes were brought up
 *                        to (`through_event_id`), so the next run reads only newer
 *                        rows. Plus what the run needs to know without re-reading
 *                        the log: a hash of the board inputs (owned cards, titles,
 *                        names), and the earliest time a loop turns STALE. The
 *                        cursor moves only after the notes were written.
 *   memory_sync_runs     one row per pass (nightly or manual): mode, counts, ok.
 *                        At most one nightly row per UTC day (unique index), so a
 *                        restart never runs the night twice.
 */
import type Database from 'better-sqlite3'

export function initMemorySyncSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_sync_cursors (
      workspace         TEXT NOT NULL,
      bot               TEXT NOT NULL,
      through_event_id  INTEGER NOT NULL DEFAULT 0,
      inputs_hash       TEXT,
      next_stale_at     TEXT,
      last_mode         TEXT,
      last_reason       TEXT,
      last_events_read  INTEGER NOT NULL DEFAULT 0,
      last_run_at       TEXT,
      last_ok_at        TEXT,
      last_error        TEXT,
      PRIMARY KEY (workspace, bot)
    );

    CREATE TABLE IF NOT EXISTS memory_sync_runs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger      TEXT NOT NULL,
      mode         TEXT NOT NULL,
      day          TEXT NOT NULL,
      started_at   TEXT NOT NULL,
      finished_at  TEXT,
      ok           INTEGER,
      summary      TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_memory_sync_runs_nightly ON memory_sync_runs(day) WHERE trigger = 'nightly';
  `)
}
