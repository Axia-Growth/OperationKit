/**
 * needs_agent card wakes for Operation Kit chat bots (obj 901328). Additive
 * CREATE TABLEs only.
 *
 * `bot_card_wakes` is the outbox: one row per needs_agent event the enqueue tick
 * (services/agent-webhooks.ts) routed to an in-product chat bot instead of a
 * webhook. Status: pending → running → done | failed, or `skipped` straight
 * away when the dedupe / rate limit swallowed it (the row stays so the reason
 * is visible). `event_id` is UNIQUE, so the same event can never queue twice.
 *
 * `bot_card_wake_self_actions` (obj 901394) records each change a bot made to a
 * card itself, as an objective_events id range, so those events never wake it.
 *
 * `agent_chat_card_wakes` is the per-bot switch. NO ROW = ON: the feature needs
 * no setup. A row with enabled = 0 turns the bot's card wakes off; its
 * needs_agent events then go to the webhook path exactly as before.
 */
import type Database from 'better-sqlite3'

export function initBotCardWakesSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_card_wakes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL,
      objective_id INTEGER NOT NULL,
      workspace TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      source_event_id INTEGER,
      need_kind TEXT NOT NULL,
      need_why TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
      skip_reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      lease_until TEXT,
      last_error TEXT,
      thread_id INTEGER,
      reply_message_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bot_card_wakes_due ON bot_card_wakes(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_bot_card_wakes_pair ON bot_card_wakes(slug, objective_id, created_at);
    -- obj 902488 (audit F24): the boot prune deletes by created_at alone (was a full scan).
    CREATE INDEX IF NOT EXISTS idx_bot_card_wakes_created ON bot_card_wakes(created_at);

    CREATE TABLE IF NOT EXISTS agent_chat_card_wakes (
      slug TEXT PRIMARY KEY COLLATE NOCASE,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- obj 901394: the objective_events id range of each change a bot made to a card
    -- in a turn of its own, so the events it caused never wake it (no loops).
    CREATE TABLE IF NOT EXISTS bot_card_wake_self_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      objective_id INTEGER NOT NULL,
      tool TEXT NOT NULL DEFAULT '',
      from_event_id INTEGER NOT NULL DEFAULT 0,
      to_event_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bot_card_wake_self_actions ON bot_card_wake_self_actions(slug, objective_id, from_event_id);
  `)
  // obj 902221 (docs/design/LOOPS.md §8.3): a wake about a LOOP carries its id.
  // Additive and nullable: a card wake outside any loop keeps NULL. A wake about
  // the loop as a whole (a loop-only decision answered, a send-back, a helper's
  // reply, the sweep's stuck / idle nudges) has no card: objective_id = 0.
  try {
    const cols = db.prepare('PRAGMA table_info(bot_card_wakes)').all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'loop_id')) db.exec('ALTER TABLE bot_card_wakes ADD COLUMN loop_id INTEGER')
    db.exec('CREATE INDEX IF NOT EXISTS idx_bot_card_wakes_loop ON bot_card_wakes(slug, loop_id, created_at)')
  } catch (err) {
    console.error('[card-wakes] loop_id column failed:', (err as Error).message)
  }
  try {
    db.prepare("DELETE FROM bot_card_wake_self_actions WHERE created_at < datetime('now', '-7 days')").run()
  } catch (err) {
    console.error('[card-wakes] self-action prune failed:', (err as Error).message)
  }
  try {
    db.prepare("DELETE FROM bot_card_wakes WHERE created_at < datetime('now', '-30 days')").run()
  } catch (err) {
    console.error('[card-wakes] prune failed:', (err as Error).message)
  }
}
