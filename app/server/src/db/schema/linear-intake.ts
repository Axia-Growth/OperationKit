/**
 * Linear intake (issue 21). Additive CREATE TABLE only.
 *
 * Moving a Linear issue into the start state (default "Todo") files a card in
 * the mapped workspace's queue; queue auto-start then runs it. Blockers from
 * Linear hold the card until they are done.
 *
 *   linear_intake_routes — which Linear team (and optionally project) feeds
 *     which workspace and board project. An admin creates these. A webhook for
 *     an issue that matches no live route does nothing.
 *   linear_issues — the last state seen for each issue in a mapped team, its
 *     blockers, whether it carries the hold label, and the card it filed. Holds
 *     are recomputed from this table, so a blocker moving to Done in Linear
 *     releases the cards waiting on it.
 *   linear_deliveries — Linear-Delivery ids already handled, so a redelivered
 *     webhook is a no-op.
 *
 * The webhook signing secret and the API key live in the secrets store at
 * workspace scope (CC_SERVER_LINEAR_WEBHOOK_SECRET, CC_SERVER_LINEAR_API_KEY),
 * never in these tables.
 */
import type Database from 'better-sqlite3'

export function initLinearIntakeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS linear_intake_routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL,
      project TEXT,
      team_key TEXT NOT NULL,
      linear_project_id TEXT,
      start_state TEXT NOT NULL DEFAULT 'Todo',
      hold_label TEXT NOT NULL DEFAULT 'hold',
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      disabled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_linear_intake_routes_ws ON linear_intake_routes(workspace, team_key);

    CREATE TABLE IF NOT EXISTS linear_issues (
      issue_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      identifier TEXT NOT NULL,
      state_name TEXT,
      state_type TEXT,
      has_hold INTEGER NOT NULL DEFAULT 0,
      blockers_json TEXT NOT NULL DEFAULT '[]',
      objective_id INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (workspace, issue_id)
    );
    CREATE INDEX IF NOT EXISTS idx_linear_issues_objective ON linear_issues(objective_id);

    CREATE TABLE IF NOT EXISTS linear_deliveries (
      delivery_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}
