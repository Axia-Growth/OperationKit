/**
 * Decision inbox Phase 3/3 (obj 904839): per-owner graduating trust.
 *
 * One row per (workspace, agent, decision category, owner). The owner is the
 * PERSON whose own answers built the streak (decisions.decided_by mapped to a
 * user), so one owner's approvals never open another owner's gate.
 *
 * state:
 *   ask        today's behaviour: the agent asks (also the state after a decline)
 *   proposed   the streak qualified; the owner sees Accept / Decline in Needs you
 *   open       the owner clicked Accept: asks in this key are settled with the
 *              recommended option, stored withdrawn, and logged in decision_policy_audit
 *   tightened  an action the gate settled was flagged, undone or reversed: back to
 *              asking; only a fresh streak (counted after tightened_at) and a new
 *              click re-open it
 *
 * Additive only: one new table, no change to any existing table, no foreign keys
 * (a deleted user or card must never be blocked by a gate row; every read
 * re-checks the person).
 */
import type Database from 'better-sqlite3'

export function initDecisionTrustGatesSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS decision_trust_gates (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace       TEXT    NOT NULL,
      agent_slug      TEXT    NOT NULL,
      category        TEXT    NOT NULL,
      owner_user_id   INTEGER NOT NULL,
      state           TEXT    NOT NULL DEFAULT 'ask',
      streak_count    INTEGER NOT NULL DEFAULT 0,
      streak_rate     REAL    NOT NULL DEFAULT 0,
      proposed_at     TEXT,
      opened_by       TEXT,
      opened_at       TEXT,
      tightened_at    TEXT,
      tighten_reason  TEXT,
      declined_at     TEXT,
      declined_by     TEXT,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE (workspace, agent_slug, category, owner_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_decision_trust_gates_owner ON decision_trust_gates (owner_user_id, state);
  `)
}
