/**
 * One shared allowance for AUTOMATIC bot actions, counted per bot and per goal
 * (obj 904959, governance lesson 4: the shared limit nobody owns gets drained).
 *
 * Follows the pattern of `ci-followup-cap.ts`: ONE counter, read at the point of
 * use, shared by every caller. Each existing limit stays exactly as it is
 * (`bot_followups_max_pending`, `bot_followups_max_hops`, the stall watchdog's one
 * restart per stall, the bot-to-bot reply wake hourly limits). This sits on top.
 *
 * What draws from the allowance (`AllowanceAction`):
 *   followup             a scheduled follow-up set in an AUTOMATIC turn
 *                        (`bot_followups.hop > 1`: no message from the person in between)
 *   stall_restart        a stall-watchdog auto-restart (`activity_log.title = 'stall_auto_restart'`)
 *   time_limit_continue  an automatic continuation after a time-limit stop
 *                        (`objective_job_attempts.kind = 'time_limit_continue'`; exists only
 *                        once PR 1267 lands, see `checkTimeLimitContinueAllowance`)
 *   continuation_card    a card a bot files in an AUTOMATIC turn (a follow-up, a card wake
 *                        or a bot wake), marked by one `activity_log` row
 *                        (`title = 'bot_auto_card_filed'`) because no existing row says
 *                        whether a person's typed message started the turn
 *
 * Every count is read from rows in the database, so it survives a restart or a
 * deploy. No new table.
 *
 * A person is never limited: callers pass `person: true` (or simply do not call)
 * for a message a person typed, a start or restart a person clicked, and work in
 * the turn a person's typed message started. Those are not counted and not refused.
 *
 * A goal is a loop. A card with no loop counts under its bot only. A card with
 * neither a bot nor a loop is not limited here (exactly as before this file).
 *
 * This module never charges money, never penalises spend, and gives a bot no way
 * to report or flag another bot.
 */
import type Database from 'better-sqlite3'
import { appendLoopEvent } from './loops/events.js'
import { URGENT_WORD } from './urgency-rule.js'
import { sqlTime } from '../lib/sqlite-util.js'

type Db = Database.Database

export const SHARED_ALLOWANCE_WINDOW_HOURS = 24
export const DEFAULT_ALLOWANCE_PER_GOAL = 12
export const DEFAULT_ALLOWANCE_PER_BOT = 30
export const DEFAULT_URGENT_RESERVE = 3
export const ALLOWANCE_PER_GOAL_SETTING = 'shared_allowance_per_goal'
export const ALLOWANCE_PER_BOT_SETTING = 'shared_allowance_per_bot'
export const URGENT_RESERVE_SETTING = 'shared_allowance_urgent_reserve'
export const ALLOWANCE_SETTING_MAX = 1000

export const TIME_LIMIT_CONTINUE_KIND = 'time_limit_continue'
export const STALL_RESTART_ACTIVITY_TITLE = 'stall_auto_restart'
export const AUTO_CARD_ACTIVITY_TITLE = 'bot_auto_card_filed'
export const ALLOWANCE_USED_KIND = 'shared_allowance_used'

export type AllowanceAction = 'followup' | 'stall_restart' | 'time_limit_continue' | 'continuation_card'
export const ALLOWANCE_ACTIONS: readonly AllowanceAction[] = ['followup', 'stall_restart', 'time_limit_continue', 'continuation_card']

export interface AllowanceLimits {
  perGoal: number
  perBot: number
  urgentReserve: number
}

function intSetting(db: Db, key: string, fallback: number, min: number): number {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    const raw = (row?.value ?? '').trim()
    if (raw === '') return fallback
    const n = Math.trunc(Number(raw))
    if (Number.isFinite(n) && n >= min) return Math.min(ALLOWANCE_SETTING_MAX, n)
  } catch { /* settings table missing: default */ }
  return fallback
}

/** Read at point of use: an admin change needs no restart. */
export function allowanceLimits(db: Db): AllowanceLimits {
  return {
    perGoal: intSetting(db, ALLOWANCE_PER_GOAL_SETTING, DEFAULT_ALLOWANCE_PER_GOAL, 1),
    perBot: intSetting(db, ALLOWANCE_PER_BOT_SETTING, DEFAULT_ALLOWANCE_PER_BOT, 1),
    urgentReserve: intSetting(db, URGENT_RESERVE_SETTING, DEFAULT_URGENT_RESERVE, 0),
  }
}


function cutoff(now: Date): Date {
  return new Date(now.getTime() - SHARED_ALLOWANCE_WINDOW_HOURS * 60 * 60 * 1000)
}

export interface AllowanceUse {
  action: AllowanceAction
  bot: string | null
  loopId: number | null
  n: number
}

/** The card's bot (who filed it, else the owner of its loop) and its goal. */
export function cardBotAndGoal(db: Db, objectiveId: number): { bot: string | null; loopId: number | null } {
  try {
    const r = db.prepare(
      `SELECT COALESCE(o.thread_agent_slug, l.owner_bot) AS bot, lc.loop_id AS loop_id
         FROM (SELECT ? AS id) c
         LEFT JOIN bot_job_origins o ON o.objective_id = c.id
         LEFT JOIN loop_cards lc ON lc.objective_id = c.id
         LEFT JOIN loops l ON l.id = lc.loop_id`,
    ).get(objectiveId) as { bot: string | null; loop_id: number | null } | undefined
    return { bot: r?.bot ?? null, loopId: r?.loop_id ?? null }
  } catch {
    return { bot: null, loopId: null }
  }
}

const CARD_JOIN = `
  LEFT JOIN bot_job_origins o ON o.objective_id = x.objective_id
  LEFT JOIN loop_cards lc ON lc.objective_id = x.objective_id
  LEFT JOIN loops l ON l.id = lc.loop_id`

/** Every automatic action in the rolling window, read from rows that already exist. */
export function listAllowanceUse(db: Db, now: Date = new Date()): AllowanceUse[] {
  const since = sqlTime(cutoff(now))
  const out: AllowanceUse[] = []
  const run = (action: AllowanceAction, sql: string) => {
    try {
      for (const r of db.prepare(sql).all(since) as { bot: string | null; loop_id: number | null; n: number }[]) {
        if (r.n > 0) out.push({ action, bot: r.bot ?? null, loopId: r.loop_id ?? null, n: Number(r.n) })
      }
    } catch { /* a table that does not exist yet contributes nothing */ }
  }
  // A follow-up set in an automatic turn. hop 1 = the turn a person's typed message started: never counted.
  run('followup', `
    SELECT f.agent_slug AS bot, lc.loop_id AS loop_id, COUNT(*) AS n
      FROM bot_followups f LEFT JOIN loop_cards lc ON lc.objective_id = f.card_id
     WHERE f.hop > 1 AND f.created_at > ?
     GROUP BY f.agent_slug, lc.loop_id`)
  run('stall_restart', `
    SELECT COALESCE(o.thread_agent_slug, l.owner_bot) AS bot, lc.loop_id AS loop_id, COUNT(*) AS n
      FROM activity_log x ${CARD_JOIN}
     WHERE x.title = '${STALL_RESTART_ACTIVITY_TITLE}' AND x.event_type = 'milestone' AND x.objective_id IS NOT NULL AND x.created_at > ?
     GROUP BY 1, 2`)
  run('time_limit_continue', `
    SELECT COALESCE(o.thread_agent_slug, l.owner_bot) AS bot, lc.loop_id AS loop_id, SUM(x.attempts) AS n
      FROM objective_job_attempts x ${CARD_JOIN}
     WHERE x.kind = '${TIME_LIMIT_CONTINUE_KIND}' AND x.last_at > ?
     GROUP BY 1, 2`)
  run('continuation_card', `
    SELECT COALESCE(o.thread_agent_slug, json_extract(x.metadata, '$.bot'), l.owner_bot) AS bot,
           COALESCE(lc.loop_id, json_extract(x.metadata, '$.loop_id')) AS loop_id, COUNT(*) AS n
      FROM activity_log x ${CARD_JOIN}
     WHERE x.title = '${AUTO_CARD_ACTIVITY_TITLE}' AND x.event_type = 'progress' AND x.created_at > ?
     GROUP BY 1, 2`)
  return out
}

export function countAllowanceUse(db: Db, key: { bot?: string | null; loopId?: number | null }, now: Date = new Date()): { goal: number; bot: number } {
  let goal = 0
  let bot = 0
  for (const u of listAllowanceUse(db, now)) {
    if (key.loopId != null && u.loopId === key.loopId) goal += u.n
    if (key.bot && u.bot === key.bot) bot += u.n
  }
  return { goal, bot }
}

// ── urgency: only from the server's own records, never from text a bot wrote ──

export interface UrgentMark {
  urgent: boolean
  /** Which part of the written rule applies: (a) person, (b) server/deploy, (c) exposure. */
  rule: 'a' | 'b' | 'c' | null
  source: string | null
}

const NOT_URGENT: UrgentMark = { urgent: false, rule: null, source: null }

/**
 * Is this goal urgent right now? Read from the server record only:
 *  (a) a person's own words: a loop item written by a person, a decision answer a
 *      person gave on the goal or one of its cards, or that person's typed chat
 *      message to the owner bot that names the goal (L-<id>);
 *  (b) the server's deploy record: a deploy that failed or rolled back;
 *  (c) the server's exposure signal: an `activity_log` blocker row titled `secret_exposure`.
 * There is deliberately NO argument a bot can pass to say "urgent".
 */
export function urgentMarkForGoal(db: Db, loopId: number | null | undefined, now: Date = new Date()): UrgentMark {
  if (loopId == null) return NOT_URGENT
  const since = cutoff(now)
  const sinceSql = sqlTime(since)
  const sinceIso = since.toISOString()
  const says = (t: unknown) => typeof t === 'string' && URGENT_WORD.test(t)
  try {
    const personEvents = db.prepare(
      "SELECT id, kind, body, decision_id FROM loop_events WHERE loop_id = ? AND actor_type = 'person' AND at > ? ORDER BY id DESC LIMIT 200",
    ).all(loopId, sinceIso) as { id: number; kind: string; body: string | null; decision_id: number | null }[]
    for (const e of personEvents) {
      if (says(e.body)) return { urgent: true, rule: 'a', source: `loop item #${e.id} written by a person` }
      if (e.kind === 'decision_answered' && e.decision_id != null) {
        const d = db.prepare('SELECT decision_note FROM decisions WHERE id = ?').get(e.decision_id) as { decision_note: string | null } | undefined
        if (says(d?.decision_note)) return { urgent: true, rule: 'a', source: `decision #${e.decision_id} answered by a person` }
      }
    }
  } catch { /* no loop timeline: fall through */ }
  try {
    const loop = db.prepare('SELECT owner_bot, requested_by_user_id FROM loops WHERE id = ?').get(loopId) as { owner_bot: string; requested_by_user_id: number | null } | undefined
    if (loop?.requested_by_user_id != null) {
      // The person's LATEST typed message to the owner bot. A wake, relay or follow-up row is not a typed message.
      const m = db.prepare(
        `SELECT id, content, meta FROM agent_chat_messages
          WHERE user_id = ? AND agent_slug = ? AND role = 'user' AND created_at > ?
          ORDER BY id DESC LIMIT 1`,
      ).get(loop.requested_by_user_id, loop.owner_bot, sinceSql) as { id: number; content: string; meta: string | null } | undefined
      const automated = !!m?.meta && /wake|followup|follow_up|relay|bot|system|queued_by/i.test(m.meta)
      if (m && !automated && says(m.content) && new RegExp(`\\bL-${loopId}\\b`, 'i').test(m.content)) {
        return { urgent: true, rule: 'a', source: `typed chat message #${m.id}` }
      }
    }
  } catch { /* no chat table: fall through */ }
  try {
    const d = db.prepare(
      "SELECT id, status FROM dev_ops_deploys WHERE status IN ('failed', 'rolled_back', 'rollback_failed') AND created_at > ? ORDER BY id DESC LIMIT 1",
    ).get(sinceSql) as { id: number; status: string } | undefined
    if (d) return { urgent: true, rule: 'b', source: `deploy #${d.id} ${d.status}` }
  } catch { /* no deploy record: fall through */ }
  try {
    const s = db.prepare(
      "SELECT id FROM activity_log WHERE title = 'secret_exposure' AND event_type = 'blocker' AND created_at > ? ORDER BY id DESC LIMIT 1",
    ).get(sinceSql) as { id: number } | undefined
    if (s) return { urgent: true, rule: 'c', source: `exposure signal #${s.id}` }
  } catch { /* fall through */ }
  return NOT_URGENT
}

/** Urgent work goes first: a stable sort that puts cards of an urgent goal ahead of the rest. */
export function orderUrgentFirst<T extends { id: number }>(db: Db, cards: T[], now: Date = new Date()): T[] {
  const memo = new Map<number | null, boolean>()
  const isUrgent = (c: T) => {
    const loopId = cardBotAndGoal(db, c.id).loopId
    if (!memo.has(loopId)) memo.set(loopId, urgentMarkForGoal(db, loopId, now).urgent)
    return memo.get(loopId) as boolean
  }
  return cards.map((c, i) => ({ c, i, u: isUrgent(c) })).sort((a, b) => Number(b.u) - Number(a.u) || a.i - b.i).map(x => x.c)
}

// ── the one check every automatic action goes through ──

export interface AllowanceKey {
  action: AllowanceAction
  bot?: string | null
  loopId?: number | null
  /** The card the action is about; fills in bot and goal when they are not given. */
  objectiveId?: number | null
  /** True for anything a person typed, clicked or directly asked for: never counted, never refused. */
  person?: boolean
  now?: Date
}

export interface AllowanceResult {
  allowed: boolean
  /** False when a person did it, or when there is no bot and no goal to count under. */
  counted: boolean
  bot: string | null
  loopId: number | null
  goalUsed: number
  botUsed: number
  limits: AllowanceLimits
  urgent: UrgentMark
  usedReserve: boolean
  /** Which limit refused the action. */
  refusedBy: 'goal' | 'bot' | null
  /** The plain tool result, e.g. "allowance used: 12 of 12 for L-63 in the last 24 hours". */
  message: string | null
}

/** May this automatic action go ahead? Never throws; fails OPEN on a DB error, like ci-followup-cap. */
export function checkSharedAllowance(db: Db, key: AllowanceKey): AllowanceResult {
  const limits = allowanceLimits(db)
  const base: AllowanceResult = {
    allowed: true, counted: false, bot: key.bot ?? null, loopId: key.loopId ?? null, goalUsed: 0, botUsed: 0,
    limits, urgent: NOT_URGENT, usedReserve: false, refusedBy: null, message: null,
  }
  if (key.person) return base
  try {
    const now = key.now ?? new Date()
    let bot = key.bot ?? null
    let loopId = key.loopId ?? null
    if (key.objectiveId != null && (bot == null || loopId == null)) {
      const c = cardBotAndGoal(db, key.objectiveId)
      bot = bot ?? c.bot
      loopId = loopId ?? c.loopId
    }
    if (!bot && loopId == null) return base
    const used = countAllowanceUse(db, { bot, loopId }, now)
    const goalFull = loopId != null && used.goal >= limits.perGoal
    const botFull = !!bot && used.bot >= limits.perBot
    const res: AllowanceResult = { ...base, counted: true, bot, loopId, goalUsed: used.goal, botUsed: used.bot }
    if (!goalFull && !botFull) return res
    // Urgent work may use a small reserve after the allowance is used. The mark is the server's, per goal.
    const urgent = urgentMarkForGoal(db, loopId, now)
    res.urgent = urgent
    if (urgent.urgent && used.goal < limits.perGoal + limits.urgentReserve && (!bot || used.bot < limits.perBot + limits.urgentReserve)) {
      res.usedReserve = true
      return res
    }
    res.allowed = false
    res.refusedBy = goalFull ? 'goal' : 'bot'
    res.message = goalFull
      ? `allowance used: ${used.goal} of ${limits.perGoal} for L-${loopId} in the last ${SHARED_ALLOWANCE_WINDOW_HOURS} hours`
      : `allowance used: ${used.bot} of ${limits.perBot} for bot ${bot} in the last ${SHARED_ALLOWANCE_WINDOW_HOURS} hours`
    return res
  } catch (err) {
    console.warn('[shared-allowance] check failed (failing open):', (err as Error).message)
    return base
  }
}

/** What a bot is told to do after a refusal. Part of the tool result, not a Needs you ask. */
export const ALLOWANCE_STOP_LINE =
  'Start nothing more on your own for this goal: no follow-up, no restart, no new card. One report has been posted on the goal. ' +
  'Do not raise a decision about this. A message or a click from a person is never limited and starts work again.'

/**
 * The marker row for a card a bot filed in an AUTOMATIC turn. Existing table, one
 * additive row; the count itself still joins `bot_job_origins` and `loop_cards`.
 */
export function recordAutoCardFiled(db: Db, p: { bot: string; objectiveId: number; workspace?: string | null; loopId?: number | null; now?: Date }): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata, created_at)
       VALUES ('operationkit', ?, ?, 'progress', ?, ?, ?, ?)`,
    ).run(
      p.workspace || '', p.objectiveId, AUTO_CARD_ACTIVITY_TITLE,
      `Card #${p.objectiveId} filed by ${p.bot} in an automatic turn (counts against the shared allowance)`,
      JSON.stringify({ kind: AUTO_CARD_ACTIVITY_TITLE, bot: p.bot, loop_id: p.loopId ?? null }),
      sqlTime(p.now ?? new Date()),
    )
  } catch (err) {
    console.warn('[shared-allowance] record failed:', (err as Error).message)
  }
}

/**
 * The allowance refused an action. Posts ONE report per goal per window on the
 * loop (what is done, what is left) and one feed line. It is progress, not a
 * blocker: no decision is raised, `has_blockers` is not set, the loop's health
 * is not changed. Returns true when this call wrote the report. Never throws.
 */
export function noteAllowanceUsed(db: Db, r: AllowanceResult, action: AllowanceAction, now: Date = new Date()): boolean {
  if (r.allowed || !r.message) return false
  console.warn(`[shared-allowance] REFUSED ${action} (bot ${r.bot ?? '?'}, ${r.loopId != null ? `L-${r.loopId}` : 'no goal'}): ${r.message}`)
  const sinceIso = cutoff(now).toISOString()
  const sinceSql = sqlTime(cutoff(now))
  const meta = { kind: ALLOWANCE_USED_KIND, action, refused_by: r.refusedBy, bot: r.bot, loop_id: r.loopId, goal_used: r.goalUsed, bot_used: r.botUsed, per_goal: r.limits.perGoal, per_bot: r.limits.perBot }
  try {
    if (r.loopId != null) {
      const prior = db.prepare(
        "SELECT 1 FROM loop_events WHERE loop_id = ? AND at > ? AND meta LIKE ? LIMIT 1",
      ).get(r.loopId, sinceIso, `%"kind":"${ALLOWANCE_USED_KIND}"%`)
      if (prior) return false
      const loop = db.prepare('SELECT owner_bot, workspace FROM loops WHERE id = ?').get(r.loopId) as { owner_bot: string; workspace: string } | undefined
      if (!loop) return false
      const cards = db.prepare(
        `SELECT o.id, o.title, o.status FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
          WHERE lc.loop_id = ? AND o.deleted_at IS NULL ORDER BY o.id`,
      ).all(r.loopId) as { id: number; title: string; status: string }[]
      const done = cards.filter(c => c.status === 'done')
      const left = cards.filter(c => c.status !== 'done' && c.status !== 'cancelled')
      const list = (cs: typeof cards) => cs.length === 0 ? 'none' : cs.slice(0, 8).map(c => `#${c.id} ${c.title.slice(0, 60)} (${c.status})`).join('; ') + (cs.length > 8 ? `; and ${cs.length - 8} more` : '')
      const body =
        `${r.message[0].toUpperCase()}${r.message.slice(1)}. Automatic follow-ups, restarts and new cards for this goal have stopped. ` +
        `Done: ${done.length === 0 ? 'none' : list(done)}. Left: ${list(left)}. ` +
        'Nothing is being asked of you. A message or a click from a person starts work again; the allowance frees up as the 24 hours roll on.'
      appendLoopEvent(db, { loopId: r.loopId, actor: { type: 'bot', slug: loop.owner_bot }, kind: 'update', body, meta, at: now.toISOString() })
      feedLine(db, loop.workspace, r.message, meta, now)
      return true
    }
    const prior = db.prepare(
      "SELECT 1 FROM activity_log WHERE title = ? AND created_at > ? AND json_extract(metadata, '$.bot') = ? AND json_extract(metadata, '$.loop_id') IS NULL LIMIT 1",
    ).get(ALLOWANCE_USED_KIND, sinceSql, r.bot)
    if (prior) return false
    feedLine(db, '', r.message, meta, now)
    return true
  } catch (err) {
    console.warn('[shared-allowance] note failed:', (err as Error).message)
    return false
  }
}

function feedLine(db: Db, workspace: string, message: string, meta: Record<string, unknown>, now: Date): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, event_type, title, detail, metadata, created_at)
       VALUES ('operationkit', ?, 'progress', ?, ?, ?, ?)`,
    ).run(workspace, ALLOWANCE_USED_KIND, message, JSON.stringify(meta), sqlTime(now))
  } catch { /* the feed is best-effort */ }
}

/**
 * THE call for PR 1267. `decideTimeLimitContinue` does not exist on main; once
 * 1267 lands, call this first inside it and return "do not continue" when
 * `allowed` is false (then `noteAllowanceUsed(db, result, 'time_limit_continue')`).
 * Its attempts of kind `time_limit_continue` are already counted above, so the
 * continuation shares the same counter the moment that kind exists.
 */
export function checkTimeLimitContinueAllowance(db: Db, objectiveId: number, now: Date = new Date()): AllowanceResult {
  return checkSharedAllowance(db, { action: 'time_limit_continue', objectiveId, now })
}

// ── admin view ──

export interface AllowanceUsageView {
  window_hours: number
  limits: { per_goal: number; per_bot: number; urgent_reserve: number }
  defaults: { per_goal: number; per_bot: number; urgent_reserve: number }
  bots: { bot: string; used: number; limit: number; by_action: Record<AllowanceAction, number> }[]
  goals: { loop_id: number; title: string | null; owner_bot: string | null; used: number; limit: number; urgent: boolean; urgent_source: string | null; by_action: Record<AllowanceAction, number> }[]
}

export function allowanceUsageView(db: Db, now: Date = new Date()): AllowanceUsageView {
  const limits = allowanceLimits(db)
  const zero = (): Record<AllowanceAction, number> => ({ followup: 0, stall_restart: 0, time_limit_continue: 0, continuation_card: 0 })
  const bots = new Map<string, Record<AllowanceAction, number>>()
  const goals = new Map<number, Record<AllowanceAction, number>>()
  for (const u of listAllowanceUse(db, now)) {
    if (u.bot) { const b = bots.get(u.bot) ?? zero(); b[u.action] += u.n; bots.set(u.bot, b) }
    if (u.loopId != null) { const g = goals.get(u.loopId) ?? zero(); g[u.action] += u.n; goals.set(u.loopId, g) }
  }
  const sum = (m: Record<AllowanceAction, number>) => ALLOWANCE_ACTIONS.reduce((a, k) => a + m[k], 0)
  return {
    window_hours: SHARED_ALLOWANCE_WINDOW_HOURS,
    limits: { per_goal: limits.perGoal, per_bot: limits.perBot, urgent_reserve: limits.urgentReserve },
    defaults: { per_goal: DEFAULT_ALLOWANCE_PER_GOAL, per_bot: DEFAULT_ALLOWANCE_PER_BOT, urgent_reserve: DEFAULT_URGENT_RESERVE },
    bots: [...bots.entries()].map(([bot, by]) => ({ bot, used: sum(by), limit: limits.perBot, by_action: by })).sort((a, b) => b.used - a.used || a.bot.localeCompare(b.bot)),
    goals: [...goals.entries()].map(([loop_id, by]) => {
      let title: string | null = null
      let owner_bot: string | null = null
      try {
        const l = db.prepare('SELECT title, owner_bot FROM loops WHERE id = ?').get(loop_id) as { title: string; owner_bot: string } | undefined
        title = l?.title ?? null
        owner_bot = l?.owner_bot ?? null
      } catch { /* no loops table */ }
      const mark = urgentMarkForGoal(db, loop_id, now)
      return { loop_id, title, owner_bot, used: sum(by), limit: limits.perGoal, urgent: mark.urgent, urgent_source: mark.source, by_action: by }
    }).sort((a, b) => b.used - a.used || a.loop_id - b.loop_id),
  }
}
