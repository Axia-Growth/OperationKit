/**
 * Full Auto (obj 901865): a per-BOT, per-workspace admin switch that stops the
 * owner being asked for routine things the install can already answer.
 * Additive CREATE TABLEs only. No row = off, so a fresh install and every
 * existing bot start OFF and behave exactly as before.
 *
 *  - `bot_full_auto`    one row per (workspace, bot chat slug) that has ever
 *                       been switched. `enabled` 0/1. Written only by
 *                       setBotFullAuto / setFullAutoForAllBots
 *                       (services/full-auto.ts), which the admin route calls
 *                       for an admin signed in in the browser. Switching one
 *                       bot never touches another bot's row; the "all bots"
 *                       action writes one row per bot in that ONE workspace and
 *                       is not a master switch (any bot can be turned off after).
 *  - `full_auto_audit`  append-only: every change (on, off, and a request that
 *                       changed nothing), which bot, single or "all bots",
 *                       who made it.
 */
import type Database from 'better-sqlite3'

export function initFullAutoSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_full_auto (
      workspace   TEXT NOT NULL,
      slug        TEXT NOT NULL,
      enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by  TEXT,
      PRIMARY KEY (workspace, slug)
    );

    CREATE TABLE IF NOT EXISTS full_auto_audit (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace   TEXT NOT NULL,
      slug        TEXT NOT NULL,
      enabled     INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      previous    INTEGER NOT NULL CHECK (previous IN (0, 1)),
      via         TEXT NOT NULL DEFAULT 'bot' CHECK (via IN ('bot', 'all_bots')),
      actor       TEXT,
      user_id     INTEGER,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_full_auto_audit_ws ON full_auto_audit(workspace, id);
  `)
}
