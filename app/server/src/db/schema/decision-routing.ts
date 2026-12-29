/**
 * Decision inbox Phase 1/3 (obj 904837): who owns a decision.
 *
 * `decision_owner_routes` is a per-workspace ownership map: a decision KIND
 * (shared/decision-rules.ts ASKABLE_KINDS) or CATEGORY (decision-digest.ts
 * DECISION_CATEGORIES) → one person, plus an optional escalation: after
 * `escalate_after_hours` unanswered, the decision moves to `escalate_to_user_id`
 * (NULL = the workspace admin). NULL `escalate_after_hours` = never escalates.
 *
 * Additive only: one new table and five nullable columns on `decisions`. No
 * foreign keys to `users(id)` (a user delete must never be blocked by them —
 * CLAUDE.md, multiplayer phase 1 note); the resolver re-checks every person at
 * use, so a deleted or demoted owner simply stops matching.
 *
 * Nothing here is read while `settings.decision_routing_enabled` is not '1'.
 */
import type Database from 'better-sqlite3'

export function initDecisionRoutingSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_owner_routes (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace            TEXT    NOT NULL,
      match_type           TEXT    NOT NULL CHECK (match_type IN ('kind', 'category')),
      match_value          TEXT    NOT NULL,
      owner_user_id        INTEGER NOT NULL,
      escalate_after_hours REAL,
      escalate_to_user_id  INTEGER,
      created_by           INTEGER,
      created_at           TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (workspace, match_type, match_value)
    );
  `)
  const cols = new Set((db.prepare('PRAGMA table_info(decisions)').all() as { name: string }[]).map(c => c.name))
  if (!cols.size) return
  const add = (name: string, type: string) => {
    if (!cols.has(name)) db.exec(`ALTER TABLE decisions ADD COLUMN ${name} ${type}`)
  }
  add('owner_user_id', 'INTEGER')
  // route | floor | fallback | escalated | manual
  add('owner_source', 'TEXT')
  add('owner_assigned_at', 'TEXT')
  add('owner_route_id', 'INTEGER')
  add('escalated_at', 'TEXT')
}
