/**
 * Decision inbox Phase 2/3 (obj 904838): the quiet audit log.
 *
 * One row for every ask the raise gate settled WITHOUT a person through the two
 * Phase 2 paths (`covered_by_context`, `auto_merge_safe_pr`), and one row for
 * every ask those paths WOULD have settled while their switch is in shadow mode.
 * The Needs you page lists these rows as "Handled without asking", with Flag /
 * Undo for the owner (Phase 3 reads the flags to tighten the rules).
 *
 * Additive only: one new table, no change to any existing table. No foreign keys
 * (a deleted card, decision or user must never be blocked by an audit row).
 */
import type Database from 'better-sqlite3'

export function initDecisionPolicyAuditSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_policy_audit (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      ts             TEXT    NOT NULL DEFAULT (datetime('now')),
      workspace      TEXT    NOT NULL,
      decision_id    INTEGER,
      objective_id   INTEGER,
      loop_id        INTEGER,
      agent_slug     TEXT,
      action         TEXT    NOT NULL,
      -- live = settled without asking; shadow = logged only, the ask went on as before
      mode           TEXT    NOT NULL DEFAULT 'live',
      kind           TEXT,
      category       TEXT,
      owner_user_id  INTEGER,
      question       TEXT,
      citation       TEXT,
      text           TEXT,
      -- auto_merge_safe_pr: merging | merged | escalated | would_merge (shadow)
      outcome        TEXT,
      repo           TEXT,
      pr_number      INTEGER,
      flagged_by     TEXT,
      flagged_at     TEXT,
      reverted_at    TEXT,
      reverted_by    TEXT,
      reopened_decision_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_decision_policy_audit_ws ON decision_policy_audit (workspace, id);
  `)
  // obj 904839: the trust gate that settled a row (additive, nullable).
  const cols = new Set((db.prepare('PRAGMA table_info(decision_policy_audit)').all() as { name: string }[]).map(c => c.name))
  if (!cols.has('trust_gate_id')) db.exec('ALTER TABLE decision_policy_audit ADD COLUMN trust_gate_id INTEGER')
}
