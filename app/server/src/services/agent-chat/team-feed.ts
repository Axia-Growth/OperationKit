/**
 * Team agent read path (obj 903028, multiplayer phase 3, spec §6.2 / §11 step 3).
 *
 * A Team agent's chats are read by ACL, not by `user_id`: every person whose
 * `agentLevel` is at least 'viewer' reads the shared feed (every person's main
 * lane, merged in id order) and any reply / side thread on the agent that is
 * not `hidden_from_team`. Each row carries who sent it.
 *
 * Read only. Nothing here runs while the multiplayer switch is off, and a
 * Private agent has no team feed (callers answer 404). Rows are returned as
 * stored: the own-address unmask (`unmaskOwn`) is for text ONE person reads,
 * and a team feed is read by several people, so it is never applied here.
 */
import { getDb } from '../../db/index.js'
import { chatRowsForDisplay, type DisplayRow } from './chat-display.js'
import { agentLevel, getAgentMeta, levelAtLeast, multiplayerAgentsEnabled } from './agent-access.js'

export interface TeamSender {
  kind: 'person' | 'agent' | 'outside_agent' | 'system'
  user_id: number | null
  label: string
  via: 'web' | 'mcp' | null
}

export interface TeamFeedMessage {
  id: number
  role: string
  content: string
  tool_name: string | null
  thread_id: number | null
  lane_user_id: number
  sender: TeamSender
  created_at: string
  /** The reply thread hanging off this row, with how many replies the viewer has not read (phase 4). */
  reply_thread?: { id: number; replies: number; unread: number } | null
}

export interface TeamThreadInfo {
  id: number
  lane_user_id: number
  parent_message_id: number | null
  started_by: string | null
}

/** True when this caller may read the agent's team feed (switch on, Team agent, viewer or above). */
export function mayReadTeamFeed(slug: string, userId: number): boolean {
  if (!multiplayerAgentsEnabled()) return false
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return false
  return levelAtLeast(agentLevel(slug, userId), 'viewer')
}

/** Who sent a stored row: the stored sender columns, else derived from role + lane owner (older rows). */
export function senderOf(r: Record<string, unknown>, names: Map<number, string>, agentName: string): TeamSender {
  const via = r.via === 'mcp' ? 'mcp' : r.via === 'web' ? 'web' : null
  const kind = typeof r.sender_kind === 'string' && ['person', 'agent', 'outside_agent', 'system'].includes(r.sender_kind)
    ? r.sender_kind as TeamSender['kind']
    : r.role === 'user' ? 'person' : r.role === 'assistant' || r.role === 'tool' ? 'agent' : 'system'
  const uid = typeof r.sender_user_id === 'number' ? r.sender_user_id : kind === 'person' ? Number(r.user_id) : null
  const stored = typeof r.sender_label === 'string' && r.sender_label.trim() ? r.sender_label.trim() : null
  const label = stored
    ?? (kind === 'person' ? (uid !== null ? names.get(uid) ?? `Person ${uid}` : 'Someone')
      : kind === 'agent' ? agentName
        : kind === 'outside_agent' ? 'An outside agent'
          : 'System')
  return { kind, user_id: uid, label, via }
}

function usernames(): Map<number, string> {
  const rows = getDb().prepare('SELECT id, username FROM users').all() as Array<{ id: number; username: string }>
  return new Map(rows.map(u => [u.id, u.username]))
}

/** obj 904928: a teammate reads the same short follow-up status line the lane's owner does, never the bot's note. */
function displayContent(r: Record<string, unknown>): string {
  let meta: DisplayRow['meta'] = null
  try { meta = typeof r.meta === 'string' && r.meta ? (JSON.parse(r.meta) as DisplayRow['meta']) : null } catch { meta = null }
  return chatRowsForDisplay([{ role: String(r.role), content: String(r.content ?? ''), tool_name: (r.tool_name as string) ?? null, meta }])[0].content
}

function toMessage(r: Record<string, unknown>, names: Map<number, string>, agentName: string): TeamFeedMessage {
  return {
    id: Number(r.id),
    role: String(r.role),
    content: displayContent(r),
    tool_name: (r.tool_name as string) ?? null,
    thread_id: typeof r.thread_id === 'number' ? r.thread_id : null,
    lane_user_id: Number(r.user_id),
    sender: senderOf(r, names, agentName),
    created_at: String(r.created_at),
  }
}

/** The shared feed: every person's MAIN lane with this agent, newest `limit` after `afterId`, in id order. */
export function teamFeed(slug: string, agentName: string, opts: { afterId?: number; limit?: number; viewerId?: number } = {}): TeamFeedMessage[] {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200))
  const rows = getDb().prepare(
    `SELECT * FROM (
       SELECT * FROM agent_chat_messages
        WHERE agent_slug = ? AND thread_id IS NULL AND id > ?
        ORDER BY id DESC LIMIT ?
     ) ORDER BY id`,
  ).all(slug, opts.afterId ?? 0, limit) as Record<string, unknown>[]
  const names = usernames()
  const out = rows.map(r => toMessage(r, names, agentName))
  if (opts.viewerId !== undefined) attachReplyThreads(slug, out, opts.viewerId)
  return out
}

/** "N replies" (and how many the viewer has not read) under each feed row that has a team-readable thread. */
function attachReplyThreads(slug: string, rows: TeamFeedMessage[], viewerId: number): void {
  if (rows.length === 0) return
  const db = getDb()
  const ids = rows.map(r => r.id)
  const threads = db.prepare(
    `SELECT t.id, t.parent_message_id AS parent,
            (SELECT COUNT(*) FROM agent_chat_messages m WHERE m.thread_id = t.id) AS replies,
            (SELECT COUNT(*) FROM agent_chat_messages m WHERE m.thread_id = t.id AND m.role = 'assistant'
                AND m.id > COALESCE((SELECT last_read_message_id FROM agent_chat_team_reads r WHERE r.user_id = ? AND r.thread_id = t.id), 0)
                AND COALESCE(m.sender_user_id, -1) != ?) AS unread
       FROM agent_chat_threads t
      WHERE t.agent_slug = ? AND COALESCE(t.hidden_from_team, 0) = 0
        AND t.parent_message_id IN (${ids.map(() => '?').join(',')})`,
  ).all(viewerId, viewerId, slug, ...ids) as Array<{ id: number; parent: number; replies: number; unread: number }>
  const byParent = new Map(threads.map(t => [t.parent, t]))
  for (const r of rows) {
    const t = byParent.get(r.id)
    r.reply_thread = t ? { id: t.id, replies: t.replies, unread: t.unread } : null
  }
}

/** The viewer has read a Team thread up to its newest message. False when the thread is not team-readable. */
export function markTeamThreadRead(slug: string, threadId: number, viewerId: number): boolean {
  const t = teamThread(slug, threadId)
  if (!t) return false
  const db = getDb()
  const last = (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM agent_chat_messages WHERE thread_id = ?').get(t.id) as { n: number }).n
  db.prepare(
    `INSERT INTO agent_chat_team_reads (user_id, thread_id, last_read_message_id) VALUES (?, ?, ?)
     ON CONFLICT(user_id, thread_id) DO UPDATE SET last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id)`,
  ).run(viewerId, t.id, last)
  return true
}

/** True when a new message to this agent's main lane must open its own reply thread (Team agent, switch on). */
export function teamAutoThread(slug: string): boolean {
  if (!multiplayerAgentsEnabled()) return false
  return getAgentMeta(slug)?.visibility === 'team'
}

/** A thread on this agent the team may read, or null (missing, another agent's, or hidden_from_team). */
export function teamThread(slug: string, threadId: number): TeamThreadInfo | null {
  if (!Number.isInteger(threadId) || threadId <= 0) return null
  const t = getDb().prepare(
    `SELECT id, user_id, parent_message_id FROM agent_chat_threads
      WHERE id = ? AND agent_slug = ? AND COALESCE(hidden_from_team, 0) = 0`,
  ).get(threadId, slug) as { id: number; user_id: number; parent_message_id: number | null } | undefined
  if (!t) return null
  return { id: t.id, lane_user_id: t.user_id, parent_message_id: t.parent_message_id ?? null, started_by: usernames().get(t.user_id) ?? null }
}

/** The messages of one team-readable thread, in id order. */
export function teamThreadMessages(slug: string, agentName: string, threadId: number, opts: { afterId?: number; limit?: number } = {}): TeamFeedMessage[] | null {
  const t = teamThread(slug, threadId)
  if (!t) return null
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200))
  const rows = getDb().prepare(
    `SELECT * FROM (
       SELECT * FROM agent_chat_messages
        WHERE agent_slug = ? AND thread_id = ? AND id > ?
        ORDER BY id DESC LIMIT ?
     ) ORDER BY id`,
  ).all(slug, t.id, opts.afterId ?? 0, limit) as Record<string, unknown>[]
  const names = usernames()
  return rows.map(r => toMessage(r, names, agentName))
}
