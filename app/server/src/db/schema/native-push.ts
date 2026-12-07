/**
 * iPhone app push devices (obj 902334). Additive CREATE TABLE only.
 *
 *   native_push_devices  one row per phone that registered for Needs-you pushes.
 *                        The APNs device token is kept as-is because it is what
 *                        a push is addressed to; it is not a credential (it can
 *                        only receive, and only for this app's bundle id). A
 *                        token Apple reports as gone is revoked, never reused.
 *
 * Nothing writes here until push is switched on (services/native-push.ts): the
 * app only registers when GET /api/native-push/status says `enabled`.
 */
import type Database from 'better-sqlite3'

export function initNativePushSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS native_push_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      platform TEXT NOT NULL DEFAULT 'ios' CHECK(platform IN ('ios')),
      token TEXT NOT NULL UNIQUE,
      environment TEXT NOT NULL DEFAULT 'production' CHECK(environment IN ('production', 'development')),
      label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_push_at TEXT,
      last_error TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_native_push_devices_user ON native_push_devices(user_id, revoked_at);
  `)
}
