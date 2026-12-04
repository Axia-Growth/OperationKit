/**
 * Sessions that run OUTSIDE this install's own workers (obj 901867): a
 * terminal (TUI / CLI) session, or a harness on another machine. Additive
 * CREATE TABLE only; no existing table is altered.
 *
 * This is the minimum registry so a later card can attach them. NOTHING writes
 * it yet: there is no route, no agent and no remote runtime. The Running work
 * list (services/sessions-introspection.ts) reads it and shows an honest empty
 * state while it holds no rows.
 *
 *   workspace     the ONE workspace the session works in (the isolation wall)
 *   user_id       the person it runs for
 *   machine       a display name for the machine ("operator-macbook", "build-box-2")
 *   kind          'tui' (a terminal session) | 'remote' (a harness elsewhere)
 *   harness       what runs it, free text ("claude-code", "codex", ...)
 *   label         what it is working on, one line
 *   status        running | waiting | idle | ended
 *   card_id       the card it works, when it works one (optional)
 *   last_seen_at  its last heartbeat; quiet for EXTERNAL_SESSION_STALE_SECONDS = stale
 */
import type Database from 'better-sqlite3'

export function initExternalSessionsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      machine TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('tui', 'remote')),
      harness TEXT,
      label TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'waiting', 'idle', 'ended')),
      card_id INTEGER,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_external_sessions_ws ON external_sessions(workspace, status, user_id);
  `)
}
