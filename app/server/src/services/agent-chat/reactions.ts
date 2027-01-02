/**
 * Emoji reactions and message links for bot chat (obj 905392).
 *
 * A reaction is a row in `agent_chat_message_reactions` and nothing else. It is
 * never written to `agent_chat_messages`, never queued, never handed to a
 * provider: adding one cannot start a bot turn, answer a decision or record an
 * approval. Every read and write goes through the caller's own (user, bot)
 * message, so a person can only react to, or be pointed at, a message of a chat
 * they can already read.
 */
import { CHAT_REACTIONS, isChatReaction, type ChatReactionEmoji, type ChatReactionSummary } from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import { lanePredicate, type ChatLane } from './threads.js'

export class ReactionRejected extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const ORDER = new Map<string, number>(CHAT_REACTIONS.map((r, i) => [r.emoji, i]))

/** Reactions on these messages, keyed by message id. Messages with none are left out. */
export function reactionsForMessages(userId: number, messageIds: number[]): Record<string, ChatReactionSummary[]> {
  const out: Record<string, ChatReactionSummary[]> = {}
  const ids = [...new Set(messageIds.filter(n => Number.isSafeInteger(n) && n > 0))]
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400)
    const rows = getDb()
      .prepare(
        `SELECT message_id, emoji, COUNT(*) AS n, MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS mine
           FROM agent_chat_message_reactions
          WHERE message_id IN (${chunk.map(() => '?').join(',')})
          GROUP BY message_id, emoji`,
      )
      .all(userId, ...chunk) as { message_id: number; emoji: string; n: number; mine: number }[]
    for (const r of rows) {
      if (!isChatReaction(r.emoji)) continue
      ;(out[String(r.message_id)] ??= []).push({ emoji: r.emoji, count: r.n, mine: r.mine === 1 })
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => (ORDER.get(a.emoji) ?? 0) - (ORDER.get(b.emoji) ?? 0))
  return out
}

/** The caller's own message with this bot, or null: the one access check every reaction and link passes. */
function ownMessage(userId: number, slug: string, messageId: number): { id: number; thread_id: number | null } | null {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return null
  const r = getDb()
    .prepare('SELECT id, thread_id FROM agent_chat_messages WHERE id = ? AND user_id = ? AND agent_slug = ?')
    .get(messageId, userId, slug) as { id: number; thread_id: number | null } | undefined
  return r ?? null
}

/** Add (`on`) or remove the caller's reaction. Answers the message's reactions afterwards. */
export function setReaction(userId: number, slug: string, messageId: number, emoji: unknown, on: boolean): ChatReactionSummary[] {
  if (!isChatReaction(emoji)) throw new ReactionRejected('That reaction is not available')
  const m = ownMessage(userId, slug, messageId)
  if (!m) throw new ReactionRejected('Message not found', 404)
  const e: ChatReactionEmoji = emoji
  if (on) getDb().prepare('INSERT OR IGNORE INTO agent_chat_message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)').run(m.id, userId, e)
  else getDb().prepare('DELETE FROM agent_chat_message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(m.id, userId, e)
  return reactionsForMessages(userId, [m.id])[String(m.id)] ?? []
}

/** Reactions go with their messages when a conversation is cleared or a thread deleted. */
export function dropOrphanReactions(): void {
  getDb().prepare('DELETE FROM agent_chat_message_reactions WHERE message_id NOT IN (SELECT id FROM agent_chat_messages)').run()
}

export interface MessageLocation {
  message_id: number
  /** null = the main conversation. */
  thread_id: number | null
  /** Set when the thread is a reply thread: the message it hangs under. */
  parent_message_id: number | null
}

/** Where a linked message lives, for the caller only. null = not theirs, or gone. */
export function locateMessage(userId: number, slug: string, messageId: number): MessageLocation | null {
  const m = ownMessage(userId, slug, messageId)
  if (!m) return null
  let parent: number | null = null
  if (m.thread_id != null) {
    try {
      const t = getDb().prepare('SELECT parent_message_id FROM agent_chat_threads WHERE id = ? AND user_id = ? AND agent_slug = ?').get(m.thread_id, userId, slug) as { parent_message_id: number | null } | undefined
      if (!t) return null
      parent = t.parent_message_id == null ? null : Number(t.parent_message_id)
    } catch { /* no parent column on a bare DB: a named thread */ }
  }
  return { message_id: m.id, thread_id: m.thread_id ?? null, parent_message_id: parent }
}

/** Rows shown above a linked message so it does not sit at the very top. */
export const ANCHOR_CONTEXT_ROWS = 10
/** The most rows one linked page may carry. A message further back than this is not opened by link. */
export const ANCHOR_MAX_ROWS = 5000

/**
 * How many of the newest rows of this lane a page must hold to include the
 * linked message (plus a little context above it). null = the message is not in
 * this lane of the caller's chat.
 */
export function anchorPageSize(userId: number, slug: string, lane: ChatLane, anchorId: number): number | null {
  const m = ownMessage(userId, slug, anchorId)
  if (!m) return null
  if (lane.kind === 'main' ? m.thread_id != null : m.thread_id !== lane.id) return null
  const p = lanePredicate(lane)
  const r = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM agent_chat_messages WHERE user_id = ? AND agent_slug = ? AND ${p.sql} AND id >= ?`)
    .get(userId, slug, ...p.params, anchorId) as { n: number }
  return Math.min(ANCHOR_MAX_ROWS, r.n + ANCHOR_CONTEXT_ROWS)
}
