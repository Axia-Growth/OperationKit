// ── Reply wakes: the queue and its guardrails (obj 902860, L-27 B7) ──
//
// When Bot B answers a `message_bot` from Bot A, the answer used to land in the
// person's chat with Bot A as a static line, and Bot A did nothing until the
// person nudged it. Now the reply queues ONE wake of Bot A in the chat lane the
// message was sent from, so it carries on with the answer (bot-reply-wake.ts
// runs the turn). This file decides whether a reply may wake anybody. It never
// calls a model and stores no message text.
//
// Guardrails (every one is a hard stop, checked before a row is queued):
//
//   opt-in at send   only a message sent from an ordinary chat turn carries
//                    `meta.wake_asker`. A message sent inside a bot-to-bot wake
//                    or a card wake never wakes its sender (the depth cap of
//                    bot-messaging.ts is unchanged and still bounds those).
//   loops excluded   a message about a loop already has its own wake (a helper
//                    reply wakes the owner), so it gets no second one here.
//   once             UNIQUE(reply_id): a reply wakes its asker at most once.
//   chain cap        `auto_hop` travels with the message: how many automatic
//                    turns in a row the sending turn already was (follow-ups and
//                    reply wakes share the one count). The wake would be hop
//                    auto_hop + 1; past `bot_reply_wake_max_hops` (default 2) no
//                    wake is queued. Only a message the person types starts a
//                    new chain.
//   rate guard       per person: at most `bot_reply_wake_pair_per_hour` (6)
//                    wakes between the same two bots in either direction, and
//                    `bot_reply_wake_asker_per_hour` (12) wakes of one bot, in
//                    any rolling hour. Two bots cannot ping-pong past it.
//   kill switch      `settings.bot_reply_wakes_enabled = '0'`.
//
// A refused wake is recorded as a `skipped` row with the reason, and the reply
// stays where it always was: a line in the person's chat.
import { getDb } from '../../db/index.js'
import { sqlTime } from '../../lib/sqlite-util.js'
import { auditBotMessage, type BotMessage } from './bot-messaging.js'

export const REPLY_WAKE_TOOL_NAME = 'bot_reply_wake'

export type ReplyWakeStatus = 'pending' | 'running' | 'done' | 'failed' | 'dropped' | 'skipped'

export interface ReplyWakeRow {
  id: number
  reply_id: number
  message_id: number
  conversation_id: number
  workspace: string
  user_id: number
  asker_slug: string
  replier_slug: string
  thread_id: number | null
  hop: number
  status: ReplyWakeStatus
  reason: string | null
  attempts: number
  next_attempt_at: string | null
  lease_until: string | null
  reply_message_id: number | null
  created_at: string
  finished_at: string | null
}

function setting(key: string): string | null {
  try {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

function intSetting(key: string, fallback: number, min: number, max: number): number {
  const raw = setting(key)
  if (raw === null || raw.trim() === '') return fallback
  const n = Math.trunc(Number(raw))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

/** Kill switch: settings.bot_reply_wakes_enabled = '0' queues nothing and parks the drain. */
export function replyWakesEnabled(): boolean {
  return setting('bot_reply_wakes_enabled') !== '0'
}

/** Most automatic turns in a row a reply wake may be. settings.bot_reply_wake_max_hops, default 2. */
export function maxReplyWakeHops(): number {
  return intSetting('bot_reply_wake_max_hops', 2, 1, 6)
}

/** Reply wakes between the same two bots (either direction) per person per hour. Default 6. */
export function replyWakePairPerHour(): number {
  return intSetting('bot_reply_wake_pair_per_hour', 6, 1, 60)
}

/** Reply wakes of one bot per person per hour. Default 12. */
export function replyWakeAskerPerHour(): number {
  return intSetting('bot_reply_wake_asker_per_hour', 12, 1, 120)
}

export function getReplyWake(id: number): ReplyWakeRow | null {
  return (getDb().prepare('SELECT * FROM bot_reply_wakes WHERE id = ?').get(id) as ReplyWakeRow | undefined) ?? null
}

export function replyWakeForReply(replyId: number): ReplyWakeRow | null {
  return (getDb().prepare('SELECT * FROM bot_reply_wakes WHERE reply_id = ?').get(replyId) as ReplyWakeRow | undefined) ?? null
}

let kick: (() => void) | null = null
/** The drain registers itself here so a queued wake runs in seconds, not at the next tick. */
export function onReplyWakeQueued(fn: (() => void) | null): void {
  kick = fn
}

export type ReplyWakeDecision =
  | { queued: true; wake: ReplyWakeRow }
  | { queued: false; reason: 'disabled' | 'not_from_chat' | 'loop' | 'duplicate' | 'hop_cap' | 'rate_pair' | 'rate_asker' | 'no_table'; wake?: ReplyWakeRow }

/** Wakes that count against the rate guard: everything that ran or will run. */
const COUNTED = "status IN ('pending', 'running', 'done', 'failed')"

/**
 * Bot B's `reply` to `msg` was stored: may it wake the bot that asked? Queues
 * the wake or records why not. Never throws: a problem here must never fail a
 * delivery that already succeeded.
 */
export function enqueueReplyWake(msg: BotMessage, reply: Pick<BotMessage, 'id'>, opts: { now?: Date; aboutLoop?: boolean } = {}): ReplyWakeDecision {
  try {
    if (!replyWakesEnabled()) return { queued: false, reason: 'disabled' }
    const meta = (msg.meta ?? {}) as Record<string, unknown>
    // Only an ordinary chat turn of the asking bot opted in, and only into its own lane.
    if (meta.wake_asker !== true || msg.origin_user_id == null || !msg.origin_agent_slug || msg.origin_agent_slug !== msg.from_slug || !msg.to_slug) {
      return { queued: false, reason: 'not_from_chat' }
    }
    if (opts.aboutLoop || meta.loop_id != null) return { queued: false, reason: 'loop' }

    const db = getDb()
    const now = opts.now ?? new Date()
    const existing = replyWakeForReply(reply.id)
    if (existing) return { queued: false, reason: 'duplicate', wake: existing }

    const autoHop = Number.isFinite(Number(meta.auto_hop)) ? Math.max(0, Math.trunc(Number(meta.auto_hop))) : 0
    const hop = autoHop + 1
    const userId = msg.origin_user_id
    const asker = msg.from_slug
    const replier = msg.to_slug
    const since = sqlTime(new Date(now.getTime() - 3_600_000))

    let refusal: 'hop_cap' | 'rate_pair' | 'rate_asker' | null = null
    if (hop > maxReplyWakeHops()) refusal = 'hop_cap'
    else {
      const pair = db
        .prepare(
          `SELECT COUNT(*) AS n FROM bot_reply_wakes
            WHERE user_id = ? AND ${COUNTED} AND created_at >= ?
              AND ((asker_slug = ? AND replier_slug = ?) OR (asker_slug = ? AND replier_slug = ?))`,
        )
        .get(userId, since, asker, replier, replier, asker) as { n: number }
      if (pair.n >= replyWakePairPerHour()) refusal = 'rate_pair'
      else {
        const own = db
          .prepare(`SELECT COUNT(*) AS n FROM bot_reply_wakes WHERE user_id = ? AND asker_slug = ? AND ${COUNTED} AND created_at >= ?`)
          .get(userId, asker, since) as { n: number }
        if (own.n >= replyWakeAskerPerHour()) refusal = 'rate_asker'
      }
    }

    const info = db
      .prepare(
        `INSERT OR IGNORE INTO bot_reply_wakes
           (reply_id, message_id, conversation_id, workspace, user_id, asker_slug, replier_slug, thread_id, hop, status, reason, next_attempt_at, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        reply.id, msg.id, msg.conversation_id, msg.workspace, userId, asker, replier, msg.origin_thread_id, hop,
        refusal ? 'skipped' : 'pending', refusal, refusal ? null : sqlTime(now), sqlTime(now), refusal ? sqlTime(now) : null,
      )
    if (info.changes === 0) return { queued: false, reason: 'duplicate', wake: replyWakeForReply(reply.id) ?? undefined }
    const wake = getReplyWake(Number(info.lastInsertRowid)) as ReplyWakeRow
    if (refusal) {
      auditBotMessage('bot_reply_wake_skipped', `${asker} was not woken by ${replier}'s reply (bot conversation #${msg.conversation_id}): ${refusal}`, {
        workspace: msg.workspace, conversation_id: msg.conversation_id, message_id: msg.id, reply_id: reply.id, from: replier, to: asker, hop, reason: refusal,
      })
      return { queued: false, reason: refusal, wake }
    }
    try { kick?.() } catch { /* the timer runs it anyway */ }
    return { queued: true, wake }
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err)
    if (!/no such table: bot_reply_wakes/.test(m)) console.warn(`[bot-reply-wake] enqueue for reply #${reply.id} failed: ${m}`)
    return { queued: false, reason: 'no_table' }
  }
}
