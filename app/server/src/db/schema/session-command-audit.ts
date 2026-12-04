/**
 * One row per command typed into a session from Running work (obj 901868),
 * allowed or refused. Additive CREATE TABLE only; no existing table is altered.
 *
 *   user_id            the person (NULL when no person: a card token / agent key)
 *   auth_via           how the request authenticated (session, agent_api_key,
 *                      session_token, card_browser, none)
 *   caller_workspace   the workspace the CALLER is pinned to when it is a card
 *                      token (its card's workspace); NULL for a person
 *   workspace          the workspace the request named
 *   session_key        the Running work row key (card:<id>, chat:<slug>, external:<id>)
 *   target_workspace   the workspace the target session really belongs to (NULL = not found)
 *   outcome            sent | refused
 *   reason             NULL when sent; else a SessionCommandRefusal
 *                      (cross_workspace, not_owner, hard_stop, not_a_person, ...)
 *   detail             hard-stop key, or the status the delivery route answered
 *   text_chars         length of the command (the text itself is not stored here:
 *                      it already lives in the card transcript / chat when sent)
 */
import type Database from 'better-sqlite3'

export function initSessionCommandAuditSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_command_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      auth_via TEXT NOT NULL,
      caller_workspace TEXT,
      workspace TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL DEFAULT '',
      target_workspace TEXT,
      outcome TEXT NOT NULL CHECK(outcome IN ('sent', 'refused')),
      reason TEXT,
      detail TEXT,
      text_chars INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_session_command_audit_ws ON session_command_audit(workspace, created_at);
  `)
}
