/**
 * Outcome-first intake (obj 901764). Additive CREATE TABLE only; no existing
 * table is altered.
 *
 * `outcome_proposals` — one row per `propose_outcome` chat tool call: the
 * breakdown a bot proposed for an outcome the person stated. Nothing is filed
 * while it is `pending`. Status:
 *
 *   pending    → waiting for the person (they can edit it)
 *   approving  → the person pressed Approve; the cards are being filed (a claim,
 *                so a double click never files twice)
 *   approved   → filed; `card_id` is the outcome card, `child_ids` its children
 *   discarded  → the person threw it away
 *
 * It belongs to ONE chat lane (user_id, agent_slug, thread_id) — the person who
 * was chatting is the only one who may approve it.
 *
 * `outcome_rules` — standing outcome rules per workspace ("before-and-after
 * screenshots on every PR"). Saved only from the person's own approve click,
 * never by a bot on its own. Removal is a soft delete (`deleted_at`) so a card
 * that froze a rule into its criteria can still say where it came from.
 *
 * Since obj 902361 a rule also carries `why` (one sentence: the reason),
 * `revisit` (a `YYYY-MM-DD` date or a condition) and `last_confirmed` (when a
 * person last confirmed it still holds). All three are nullable columns added
 * with ALTER TABLE ADD COLUMN, so every row saved before stays valid and its
 * `last_confirmed` is NULL = unknown — never back-filled with created_at or
 * today (a date we do not know is not invented).
 *
 * obj 902671: a pending proposal can be REVISED in place by the bot that made
 * it, after the person replies to it in the chat. Three additive, nullable
 * columns on `outcome_proposals` record that: `revised_at` (when the bot last
 * replaced the content), `revision_count` and `revision_note` (the bot's one
 * line on what changed). NULL = never revised. A revision never changes
 * `status`: only the person's Approve click files anything.
 *
 * obj 904926: a clear, specific request is FILED AND STARTED from the person's
 * first message (`propose_outcome` with `start_now`), with no approval click.
 * Five additive, nullable columns on `outcome_proposals` record that and what
 * the person did afterwards: `start_mode` (`'file_and_start'`; NULL = filed by
 * the person's Approve click, as before), `edited_at` / `edit_count` (the
 * person edited the filed cards from the chat panel) and `stopped_at` /
 * `stopped_by` (the person pressed Stop on the panel). `status` keeps its four
 * values: a filed-and-started proposal is `approved`, exactly like a clicked one.
 *
 * Both tables hold free text a bot or person typed, so they are in
 * SCRUBBED_TABLES (a secret-shaped value never lands in them).
 */
import type Database from 'better-sqlite3'
import { RULE_SUNSET_STARTED_SETTING } from '../../../../shared/memory-log.js'

export function initOutcomeIntakeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outcome_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      agent_slug TEXT NOT NULL,
      thread_id INTEGER,
      workspace TEXT NOT NULL,
      proposal_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approving', 'approved', 'discarded')),
      card_id INTEGER,
      child_ids TEXT,
      start_note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_outcome_proposals_lane ON outcome_proposals(user_id, agent_slug, status);

    CREATE TABLE IF NOT EXISTS outcome_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL,
      text TEXT NOT NULL,
      applies_to TEXT NOT NULL DEFAULT 'pr' CHECK (applies_to IN ('pr', 'all')),
      created_by INTEGER,
      source_proposal_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT,
      deleted_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_outcome_rules_ws ON outcome_rules(workspace, deleted_at);
  `)
  // obj 902361: additive, nullable. Existing rows keep NULL (= no reason recorded, last confirmed unknown).
  const cols = new Set((db.prepare('PRAGMA table_info(outcome_rules)').all() as { name: string }[]).map(c => c.name))
  for (const col of OUTCOME_RULE_REASON_COLUMNS) {
    if (!cols.has(col)) db.exec(`ALTER TABLE outcome_rules ADD COLUMN ${col} TEXT`)
  }
  // obj 904956: additive, nullable. `ends_at` = when a rule no person saved stops applying
  // (NULL on every rule a person saved: those do not end). `renewed_by` = the user who last
  // renewed it. No existing row is changed here.
  for (const [col, type] of OUTCOME_RULE_SUNSET_COLUMNS) {
    if (!cols.has(col)) db.exec(`ALTER TABLE outcome_rules ADD COLUMN ${col} ${type}`)
  }
  // The moment this change was first deployed, written ONCE. A bot / worker / system rule
  // saved before it has no end date of its own: its window is counted from here, never
  // from an invented past date (services/memory-log/rules.ts `legacyRuleEndsAt`).
  try {
    db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('${RULE_SUNSET_STARTED_SETTING}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`).run()
  } catch { /* no settings table yet (a bare test database): such rules simply do not end */ }
  // obj 902671: additive, nullable. Existing rows keep NULL (= never revised).
  const pcols = new Set((db.prepare('PRAGMA table_info(outcome_proposals)').all() as { name: string }[]).map(c => c.name))
  for (const [col, type] of OUTCOME_PROPOSAL_REVISION_COLUMNS) {
    if (!pcols.has(col)) db.exec(`ALTER TABLE outcome_proposals ADD COLUMN ${col} ${type}`)
  }
  // obj 904926: additive, nullable. Existing rows keep NULL (= filed by an Approve click, never edited or stopped).
  for (const [col, type] of OUTCOME_PROPOSAL_FILED_COLUMNS) {
    if (!pcols.has(col)) db.exec(`ALTER TABLE outcome_proposals ADD COLUMN ${col} ${type}`)
  }
}

/** The file-and-start columns obj 904926 added to `outcome_proposals` (all nullable). */
export const OUTCOME_PROPOSAL_FILED_COLUMNS = [
  ['start_mode', 'TEXT'],
  ['edited_at', 'TEXT'],
  ['edit_count', 'INTEGER'],
  ['stopped_at', 'TEXT'],
  ['stopped_by', 'INTEGER'],
] as const

/** The revision columns obj 902671 added to `outcome_proposals` (all nullable). */
export const OUTCOME_PROPOSAL_REVISION_COLUMNS = [
  ['revised_at', 'TEXT'],
  ['revision_count', 'INTEGER'],
  ['revision_note', 'TEXT'],
] as const

/** The end-date columns obj 904956 added to `outcome_rules` (all nullable). */
export const OUTCOME_RULE_SUNSET_COLUMNS = [
  ['ends_at', 'TEXT'],
  ['renewed_by', 'INTEGER'],
] as const

/** The reason columns obj 902361 added to `outcome_rules` (all nullable TEXT). */
export const OUTCOME_RULE_REASON_COLUMNS = ['why', 'revisit', 'last_confirmed'] as const
