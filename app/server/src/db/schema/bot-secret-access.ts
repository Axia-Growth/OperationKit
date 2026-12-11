import type Database from 'better-sqlite3'

/**
 * Per-bot secret access (obj 901484). Three tables. A grant row = ONE chat bot may send ONE named
 * secret to the listed exact hosts with the listed methods, in ONE workspace.
 *
 * Additive only: three new tables, nothing altered. It never holds a value, and it
 * never touches a `secrets` row or the workspace-wide `secrets_broker_policy`
 * setting (Settings → Secrets → Bot access), which keeps working unchanged.
 * Read and written only by services/agent-chat/bot-secret-access.ts.
 */
export function initBotSecretAccessSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_chat_bot_secret_grants (
      slug TEXT NOT NULL COLLATE NOCASE,
      workspace TEXT NOT NULL,
      secret_name TEXT NOT NULL,
      hosts TEXT NOT NULL,
      methods TEXT NOT NULL,
      granted_by INTEGER,
      granted_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (slug, workspace, secret_name)
    );
    -- "All secrets" switch: ONE bot may use every Workspace-scope secret of ONE
    -- workspace (also ones added later). mode = 'read' (GET, HEAD) or 'write'.
    CREATE TABLE IF NOT EXISTS agent_chat_bot_secret_all (
      slug TEXT NOT NULL COLLATE NOCASE,
      workspace TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'read',
      granted_by INTEGER,
      granted_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (slug, workspace)
    );
    -- The host(s) an admin confirmed for one secret in one workspace, once per
    -- key (not per bot). Read ONLY for bots with the All secrets switch; it
    -- gives nothing to any other bot.
    CREATE TABLE IF NOT EXISTS agent_chat_secret_hosts (
      workspace TEXT NOT NULL,
      secret_name TEXT NOT NULL,
      hosts TEXT NOT NULL,
      confirmed_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (workspace, secret_name)
    );
    -- The secret access switch (obj 902855): ONE bot's secret access in ONE
    -- workspace, on or off, set by an admin. It is independent of Full access:
    -- neither switch reads or writes the other. No row = on (what every bot had
    -- before this table); a row with enabled = 0 turns every secret path off for
    -- that bot there WITHOUT deleting its grants or its All secrets choice.
    CREATE TABLE IF NOT EXISTS agent_chat_bot_secret_switch (
      slug TEXT NOT NULL COLLATE NOCASE,
      workspace TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (slug, workspace)
    );
  `)
}

/** runOnce marker for the Full access / secret access decoupling (obj 902855). */
export const SECRET_SWITCH_DECOUPLE_MIGRATION = 'bot_secret_switch_decouple_full_access_v1'

/**
 * One-time carry-over for the decoupling (obj 902855). Before it, a bot with
 * Full access on in a workspace could use NO secret there. That wall is gone,
 * so every such bot gets an explicit OFF row: it keeps exactly the secret
 * access it had (none) until an admin switches secrets on for it.
 *
 * Additive and non-destructive: it only INSERTs switch rows (never over an
 * existing one) plus one audit line each. Grants, the All secrets choice and
 * Full access itself are not touched. To roll back, delete the rows it wrote
 * (`updated_by = 'system:decouple-migration'`).
 *
 * "On today" = the stored switch is on and its expiry has not passed. A row
 * whose workspace grant was revoked is included too: writing OFF there can only
 * narrow. Returns the (slug, workspace) pairs it switched off.
 */
export function decoupleSecretsFromFullAccess(db: Database.Database, now = new Date()): Array<{ slug: string; workspace: string }> {
  const nowSql = now.toISOString().slice(0, 19).replace('T', ' ')
  let rows: Array<{ slug: string; workspace: string }> = []
  try {
    rows = db
      .prepare('SELECT slug, workspace FROM agent_chat_bot_full_access WHERE enabled = 1 AND (expires_at IS NULL OR expires_at > ?) ORDER BY slug, workspace')
      .all(nowSql) as Array<{ slug: string; workspace: string }>
  } catch {
    return [] // no Full access table: nobody had the wall, nothing to carry over
  }
  const written: Array<{ slug: string; workspace: string }> = []
  for (const r of rows) {
    const changed = db
      .prepare("INSERT OR IGNORE INTO agent_chat_bot_secret_switch (slug, workspace, enabled, updated_by) VALUES (?, ?, 0, 'system:decouple-migration')")
      .run(r.slug, r.workspace).changes
    if (changed === 0) continue
    written.push(r)
    try {
      db.prepare("INSERT INTO secret_access_log (actor_user_id, action, scope, key, source, detail) VALUES (NULL, 'bot_access', ?, '*', 'cli', ?)").run(
        `bot:${r.slug}@${r.workspace}`,
        `bot=${r.slug} workspace=${r.workspace} secret access switched off (carried over: Full access was on, so it had none)`.slice(0, 200),
      )
    } catch { /* an older log table without source/detail: the switch row is the record */ }
  }
  return written
}

/** runOnce marker for undoing the decoupling carry-over (obj 902882). */
export const SECRET_SWITCH_UNDO_CARRY_OVER_MIGRATION = 'bot_secret_switch_undo_decouple_carry_over_v1'

/**
 * Undo the carry-over above (obj 902882). Its OFF rows landed on exactly the bots
 * the owner trusts most (the ones he gave Full access), against his standing rule
 * from loop L-20 / card #902736: every bot has secret access in its workspace by
 * default. This deletes ONLY the rows that migration wrote
 * (`updated_by = 'system:decouple-migration'`, its own documented rollback), so
 * those bots fall back to the default (no row = on). A row an admin set by hand
 * (any other `updated_by`) is never touched, and nothing else is read or
 * written. One `secret_access_log` line per removed row, by name only.
 * Returns the (slug, workspace) pairs it switched back to the default.
 */
export function undoDecoupleCarryOver(db: Database.Database): Array<{ slug: string; workspace: string }> {
  let rows: Array<{ slug: string; workspace: string }> = []
  try {
    rows = db
      .prepare("SELECT slug, workspace FROM agent_chat_bot_secret_switch WHERE updated_by = 'system:decouple-migration' ORDER BY slug, workspace")
      .all() as Array<{ slug: string; workspace: string }>
  } catch {
    return []
  }
  const removed: Array<{ slug: string; workspace: string }> = []
  for (const r of rows) {
    const changed = db
      .prepare("DELETE FROM agent_chat_bot_secret_switch WHERE slug = ? AND workspace = ? AND updated_by = 'system:decouple-migration'")
      .run(r.slug, r.workspace).changes
    if (changed === 0) continue
    removed.push(r)
    try {
      db.prepare("INSERT INTO secret_access_log (actor_user_id, action, scope, key, source, detail) VALUES (NULL, 'bot_access', ?, '*', 'cli', ?)").run(
        `bot:${r.slug}@${r.workspace}`,
        `bot=${r.slug} workspace=${r.workspace} secret access back to the default (on): carry-over OFF row removed`.slice(0, 200),
      )
    } catch { /* an older log table without source/detail: the deleted row is the record */ }
  }
  return removed
}
