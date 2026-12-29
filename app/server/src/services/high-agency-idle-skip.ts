/**
 * Skip an hourly High Agency wake when nothing the bot owns has changed (L-51,
 * obj 904788).
 *
 * A level-10 bot wakes every hour. Most of those wakes find every open item
 * waiting on the owner and change nothing — no card, no session needed to
 * re-discover that. This module computes a HOST-ONLY (no model, no new GitHub
 * call) fingerprint of what a bot can act on, and the routine scheduler
 * (`fireAiRoutine` in `routine-scheduler.ts`) skips the wake — no card, no
 * session — when that fingerprint is unchanged since the bot's last COMPLETED
 * wake.
 *
 * OFF by default: `settings.high_agency_skip_idle_wakes_enabled` (no row, or
 * anything but `'1'`, = off; `decideHighAgencyWakeSkip` then always returns
 * `skip: false`, byte-for-byte today's behavior).
 *
 * What the fingerprint covers (see the decision doc for the full rationale):
 *   - every non-terminal card the bot owns: id, status, ai_review_verdict,
 *     latest activity_log id (stands in for "last owner/agent message"), and
 *     the cached PR state/number from `objective_prs` (no live GitHub call —
 *     check-rollup / mergeStateStatus are not persisted per card today, so
 *     they are left out; see the decision doc)
 *   - every loop the bot owns: state, health, card count, open decision count,
 *     latest loop_events id
 *   - every decision the bot raised (`decisions.agent_slug`): state + chosen
 *   - supervisor flags routed to the bot (`review_items.routed_to = agent:<slug>`)
 *   - the newest chat message id the owner sent the bot (a new message always
 *     changes this)
 *   - the server's own running commit (`process.env.GIT_SHA`)
 *
 * Holds no secret value — only ids, enums and counts.
 */
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { tableExists } from '../lib/sqlite-util.js'

export const HIGH_AGENCY_IDLE_SKIP_SETTING = 'high_agency_skip_idle_wakes_enabled'

/** Never skip more than this many wakes in a row — one full wake a day always runs. */
export const MAX_SKIPS_IN_A_ROW = 23
/** ...or more than this long since the last ACTUAL (non-skipped) wake, whichever comes first. */
export const MAX_SKIP_WINDOW_MS = 24 * 60 * 60 * 1000

function tableCols(db: Database.Database, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
  } catch {
    return new Set()
  }
}

export function initHighAgencyIdleSkipSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS high_agency_wake_skip_state (
      slug             TEXT PRIMARY KEY,
      last_fingerprint TEXT,
      last_run_at      TEXT,
      skip_streak      INTEGER NOT NULL DEFAULT 0,
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
}

/** Off unless an admin explicitly turned it on. No row = off (today's behavior). */
export function highAgencyIdleSkipEnabled(db: Database.Database): boolean {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(HIGH_AGENCY_IDLE_SKIP_SETTING) as
      | { value: string }
      | undefined
    return row?.value === '1'
  } catch {
    return false
  }
}

export interface FingerprintResult {
  fingerprint: string | null
  /** Set when the fingerprint could not be computed — the caller must run the wake. */
  error?: string
}

/**
 * A pure, deterministic digest of everything this bot can currently act on.
 * Read-only; never throws (an internal failure comes back as `error`, and the
 * caller treats that as "must run the wake").
 */
export function computeHighAgencyFingerprint(db: Database.Database, slug: string): FingerprintResult {
  try {
    initHighAgencyIdleSkipSchema(db)
    const parts: unknown[] = []

    // ── cards the bot owns (simplified ownership rule: owner_bot, else
    // agent_context when owner_bot is unset — the same two-step order as
    // services/bots/card-owner.ts, without the registry/alias resolution it
    // adds for display; see the decision doc) ──
    const objCols = tableCols(db, 'objectives')
    if (!objCols.size) throw new Error('objectives table is unreadable')
    const hasPrUrl = objCols.has('pr_url')
    const cards = db
      .prepare(
        `SELECT id, status, ${objCols.has('ai_review_verdict') ? 'ai_review_verdict' : 'NULL AS ai_review_verdict'}
           FROM objectives
          WHERE status NOT IN ('done', 'cancelled')
            AND (owner_bot = ? OR (owner_bot IS NULL AND agent_context = ?))
          ORDER BY id`,
      )
      .all(slug, slug) as { id: number; status: string; ai_review_verdict: string | null }[]

    const hasActivity = tableExists(db, 'activity_log')
    const hasPrs = tableExists(db, 'objective_prs')
    const cardFingerprints = cards.map((c) => {
      const lastActivity = hasActivity
        ? ((db.prepare('SELECT MAX(id) AS m FROM activity_log WHERE objective_id = ?').get(c.id) as { m: number | null } | undefined)?.m ?? null)
        : null
      const pr = hasPrs
        ? (db
            .prepare('SELECT pr_number, state FROM objective_prs WHERE objective_id = ? ORDER BY id DESC LIMIT 1')
            .get(c.id) as { pr_number: number; state: string } | undefined)
        : undefined
      return {
        id: c.id,
        status: c.status,
        verdict: c.ai_review_verdict,
        last_activity_id: lastActivity,
        pr: pr ? { number: pr.pr_number, state: pr.state } : hasPrUrl ? null : undefined,
      }
    })
    parts.push(['cards', cardFingerprints])

    // ── loops the bot owns ──
    if (tableExists(db, 'loops')) {
      const loops = db.prepare('SELECT id, state, health FROM loops WHERE owner_bot = ? ORDER BY id').all(slug) as {
        id: number
        state: string
        health: string
      }[]
      const hasDecisions = tableExists(db, 'decisions')
      const loopFingerprints = loops.map((l) => {
        const cardCount = (db.prepare('SELECT COUNT(*) AS n FROM loop_cards WHERE loop_id = ?').get(l.id) as { n: number }).n
        const openDecisions = hasDecisions
          ? (db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE loop_id = ? AND state = 'open'").get(l.id) as { n: number }).n
          : 0
        const latestEvent = (
          db.prepare('SELECT MAX(id) AS m FROM loop_events WHERE loop_id = ?').get(l.id) as { m: number | null } | undefined
        )?.m ?? null
        return { id: l.id, state: l.state, health: l.health, card_count: cardCount, open_decisions: openDecisions, latest_event_id: latestEvent }
      })
      parts.push(['loops', loopFingerprints])
    } else {
      parts.push(['loops', null])
    }

    // ── decisions the bot raised ──
    if (tableExists(db, 'decisions')) {
      const decisions = db
        .prepare('SELECT id, state, chosen FROM decisions WHERE agent_slug = ? ORDER BY id')
        .all(slug) as { id: number; state: string; chosen: string | null }[]
      parts.push(['decisions', decisions])
    } else {
      parts.push(['decisions', null])
    }

    // ── supervisor flags routed to the bot ──
    if (tableExists(db, 'review_items')) {
      const flags = db
        .prepare('SELECT id, state FROM review_items WHERE routed_to = ? ORDER BY id')
        .all(`agent:${slug}`) as { id: number; state: string }[]
      parts.push(['flags', flags])
    } else {
      parts.push(['flags', null])
    }

    // ── newest owner message to the bot ──
    if (tableExists(db, 'agent_chat_messages')) {
      const latest = db
        .prepare("SELECT MAX(id) AS m FROM agent_chat_messages WHERE agent_slug = ? AND role = 'user'")
        .get(slug) as { m: number | null } | undefined
      parts.push(['last_owner_message_id', latest?.m ?? null])
    } else {
      parts.push(['last_owner_message_id', null])
    }

    // ── the server's own running commit ──
    parts.push(['live_commit', process.env.GIT_SHA ?? null])

    const fingerprint = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    return { fingerprint }
  } catch (err) {
    return { fingerprint: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Did the bot's own PREVIOUS wake end in a state that must never be followed by
 * a skip: it failed, was cut off (usage limit / timeout / oom / crash — anything
 * `objectives.last_end_reason` records), or it ended in `review` / `ai_review`
 * with an open decision never answered? `routineId` is the bot's managed
 * `high-agency:<slug>` routine; the previous wake is the newest card it fired.
 */
export function previousWakeBlocksSkip(db: Database.Database, routineId: number): { blocks: boolean; reason?: string } {
  try {
    const objCols = tableCols(db, 'objectives')
    if (!objCols.size) return { blocks: true, reason: 'objectives table is unreadable' }
    const prev = db
      .prepare(
        `SELECT id, status${objCols.has('last_end_reason') ? ', last_end_reason' : ''}
           FROM objectives WHERE routine_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(routineId) as { id: number; status: string; last_end_reason?: string | null } | undefined
    if (!prev) return { blocks: false }
    if (prev.status === 'cancelled') return { blocks: true, reason: `previous wake #${prev.id} was cancelled` }
    if (prev.status === 'queue') {
      // A card the routine filed but never spawned a session for (the stranded-card
      // retry below exists for exactly this) — never skip while a retry is owed.
      return { blocks: true, reason: `previous wake #${prev.id} never started a session` }
    }
    if (prev.last_end_reason) {
      return { blocks: true, reason: `previous wake #${prev.id} was cut off (${prev.last_end_reason})` }
    }
    if (prev.status === 'review' || prev.status === 'ai_review') {
      const openDecision = tableExists(db, 'decisions')
        ? db.prepare("SELECT 1 FROM decisions WHERE objective_id = ? AND state = 'open' LIMIT 1").get(prev.id)
        : undefined
      if (openDecision) return { blocks: true, reason: `previous wake #${prev.id} ended needs_review with an open decision` }
      return { blocks: true, reason: `previous wake #${prev.id} is still parked in ${prev.status}` }
    }
    return { blocks: false }
  } catch (err) {
    return { blocks: true, reason: `could not read the previous wake: ${err instanceof Error ? err.message : String(err)}` }
  }
}

interface SkipStateRow {
  slug: string
  last_fingerprint: string | null
  last_run_at: string | null
  skip_streak: number
}

function loadSkipState(db: Database.Database, slug: string): SkipStateRow | undefined {
  initHighAgencyIdleSkipSchema(db)
  return db.prepare('SELECT * FROM high_agency_wake_skip_state WHERE slug = ?').get(slug) as SkipStateRow | undefined
}

export interface SkipDecision {
  skip: boolean
  reason: string
  fingerprint: string | null
}

/**
 * Decide whether to skip this cron fire of a High Agency wake. Never throws.
 * The caller (routine-scheduler.ts) must call `recordHighAgencyWakeRun` after a
 * wake it did NOT skip actually fires, so the next decision compares against
 * the right baseline.
 */
export function decideHighAgencyWakeSkip(
  db: Database.Database,
  slug: string,
  routineId: number,
  now: Date = new Date(),
): SkipDecision {
  if (!highAgencyIdleSkipEnabled(db)) return { skip: false, reason: 'idle-skip setting is off', fingerprint: null }

  const prevBlock = previousWakeBlocksSkip(db, routineId)
  if (prevBlock.blocks) return { skip: false, reason: prevBlock.reason ?? 'previous wake blocks a skip', fingerprint: null }

  const state = loadSkipState(db, slug)
  const { fingerprint, error } = computeHighAgencyFingerprint(db, slug)
  if (error || fingerprint === null) {
    return { skip: false, reason: `fingerprint could not be computed: ${error ?? 'unknown error'}`, fingerprint: null }
  }

  if (!state || !state.last_fingerprint || !state.last_run_at) {
    return { skip: false, reason: 'no prior completed wake to compare against', fingerprint }
  }
  if (state.skip_streak >= MAX_SKIPS_IN_A_ROW) {
    return { skip: false, reason: `${MAX_SKIPS_IN_A_ROW} wakes already skipped in a row — running one full wake`, fingerprint }
  }
  const sinceLastRun = now.getTime() - new Date(state.last_run_at).getTime()
  if (!Number.isFinite(sinceLastRun) || sinceLastRun >= MAX_SKIP_WINDOW_MS) {
    return { skip: false, reason: '24 hours since the last wake that actually ran — running one full wake', fingerprint }
  }
  if (state.last_fingerprint !== fingerprint) {
    return { skip: false, reason: 'the bot fingerprint changed since its last completed wake', fingerprint }
  }
  return { skip: true, reason: `wake skipped: nothing changed since ${state.last_run_at}`, fingerprint }
}

/** Call after a wake actually fires (was not skipped): resets the skip streak and baseline. */
export function recordHighAgencyWakeRun(db: Database.Database, slug: string, fingerprint: string | null, now: Date = new Date()): void {
  initHighAgencyIdleSkipSchema(db)
  db.prepare(
    `INSERT INTO high_agency_wake_skip_state (slug, last_fingerprint, last_run_at, skip_streak, updated_at)
     VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(slug) DO UPDATE SET last_fingerprint = excluded.last_fingerprint, last_run_at = excluded.last_run_at,
       skip_streak = 0, updated_at = excluded.updated_at`,
  ).run(slug, fingerprint, now.toISOString(), now.toISOString())
}

/** Call after a wake was skipped: bumps the streak (last_run_at is untouched — it tracks the last ACTUAL run). */
export function recordHighAgencyWakeSkip(db: Database.Database, slug: string, now: Date = new Date()): void {
  initHighAgencyIdleSkipSchema(db)
  db.prepare(
    `INSERT INTO high_agency_wake_skip_state (slug, skip_streak, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(slug) DO UPDATE SET skip_streak = skip_streak + 1, updated_at = excluded.updated_at`,
  ).run(slug, now.toISOString())
}
