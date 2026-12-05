/**
 * Home Screen app passes (obj 902333). Additive CREATE TABLE only.
 *
 * iPhone runs a Home Screen web app in its own cookie jar and leaves the app
 * (opens Safari) on any navigation to another origin. Behind Cloudflare Access
 * every expired Access session used to do exactly that: a 302 to
 * `<team>.cloudflareaccess.com`. A pass lets the app re-open its Access session
 * on this install's own origin instead (services/home-screen-app.ts).
 *
 *   home_screen_app_passes  one row per paired Home Screen app (a device). Only
 *                           the sha256 of the pass is stored; the pass itself
 *                           lives in an httpOnly cookie scoped to /api/pwa.
 *   home_screen_app_codes   short-lived, single-use pairing codes a signed-in
 *                           browser shows so a fresh Home Screen app can get its
 *                           pass. Hash only, 10 minutes, one live code per person.
 */
import type Database from 'better-sqlite3'

export function initHomeScreenAppSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS home_screen_app_passes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      via TEXT NOT NULL DEFAULT 'code' CHECK(via IN ('code', 'device')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_home_screen_app_passes_user ON home_screen_app_passes(user_id, revoked_at);

    CREATE TABLE IF NOT EXISTS home_screen_app_codes (
      code_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_home_screen_app_codes_user ON home_screen_app_codes(user_id);
  `)
}
