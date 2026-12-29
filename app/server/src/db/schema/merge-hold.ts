/**
 * Structured merge hold (obj 904725, loop L-47).
 *
 * The read-only report on card #904722 found that "PR only" / "no merge" /
 * "no deploy" written in a card's title, description or acceptance criteria has
 * NO effect: the delivery loop (`services/delivery-loop/`) decides purely from
 * structured fields (status, ai_review_verdict, pr_url/pr_number, workspace,
 * GitHub PR state/CI/labels) and never reads a card's free text. A GitHub
 * `hold` label only exists once a PR is open, and an exclusion list needs a PR
 * number up front — so a card that must never auto-merge needs its OWN
 * explicit, structured flag, settable at file time, before any PR exists.
 *
 * `objectives.merge_hold` (0/1, default 0) is that flag. While it is set:
 *  - the delivery loop's precheck (`precheckLoopCard` in merge.ts) skips the
 *    card before any GitHub call, with a readable reason, and never reaches
 *    the merge or deploy steps;
 *  - the loop also best-effort adds the GitHub `hold` label to the card's PR
 *    (once it has one) so a merge from any OTHER path is caught by the
 *    existing label check in `lib/pr-hold.ts`.
 *
 * `merge_hold_audit` is the durable trail of every set/lift, independent of
 * `activity_log` so "who held this and who lifted it" survives even if the
 * card's activity log is pruned. Additive only: CREATE TABLE IF NOT EXISTS +
 * column-checked ALTERs, so a second boot runs no DDL.
 */
import type Database from 'better-sqlite3'

export function initMergeHoldSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS merge_hold_audit (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id INTEGER NOT NULL,
      action       TEXT NOT NULL CHECK (action IN ('set', 'lifted')),
      actor        TEXT,
      actor_kind   TEXT,
      note         TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_merge_hold_audit_obj ON merge_hold_audit(objective_id, created_at);
  `)
  const cols = new Set(
    (db.prepare('PRAGMA table_info(objectives)').all() as { name: string }[]).map((c) => c.name),
  )
  if (cols.size === 0) return
  if (!cols.has('merge_hold')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold INTEGER NOT NULL DEFAULT 0')
  if (!cols.has('merge_hold_set_by')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold_set_by TEXT')
  if (!cols.has('merge_hold_set_at')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold_set_at TEXT')
  if (!cols.has('merge_hold_note')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold_note TEXT')
  if (!cols.has('merge_hold_lifted_by')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold_lifted_by TEXT')
  if (!cols.has('merge_hold_lifted_at')) db.exec('ALTER TABLE objectives ADD COLUMN merge_hold_lifted_at TEXT')
}
