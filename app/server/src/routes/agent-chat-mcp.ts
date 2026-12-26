/**
 * Messaging a chat agent from another AI client (obj 903028, multiplayer phase 7, spec §7).
 *
 *   GET  /mcp/agents                          the agents the key's person can use, with the level
 *   POST /mcp/agents/:slug/messages           { text, thread_id?, idempotency_key? } → { message_id, thread_id }
 *   GET  /mcp/agents/:slug/threads/:id        one thread's messages (?after=<id>), capped
 *
 * The ONLY place an agent key (or an MCP OAuth token, the same principal) writes
 * to a chat agent: every other `/api/agent-chat/agents/:slug/*` write refuses
 * keys. The guard puts all three behind `agents:chat`, an opt-in scope never in
 * the default set; these routes refuse anything that is not an agent key.
 *
 * Rights are never more than the person's (spec §7.1). Each call re-checks:
 *   - the switch is on (off = 409, nothing written: an agent key could not chat
 *     before this change, so the off state stays exactly that);
 *   - the person's level on the agent (`agentLevel`): a viewer may read, sending
 *     needs member; no level = the same 404 as a missing agent, so a Private agent
 *     answers only its owner's own keys;
 *   - the key's workspace list must share a workspace with what the person may
 *     use the agent in (`botWorkspacesFor`).
 * A message is stored as `sender_kind='outside_agent'` ("<key label>, acting for
 * <person>", via mcp); the model sees it as an unverified relay in an untrusted
 * frame (`outsideAgentTextForModel`). It can never approve or act for the person:
 * any turn that delivers such a row (this route's own turn, the queue drain, or
 * the person's browser turn that picks a queued row up) is an outside-agent turn
 * (`ToolContext.outsideAgentTurn`, from the row's `meta.outside_agent`), which is
 * not offered and cannot run the tools in `OUTSIDE_AGENT_REFUSED_TOOLS`
 * (lib/outside-agent-turn.ts: merges, deploys, the Dev operator and Cloudflare
 * tools, Full access act tools, filing tools). The turn also has no browser
 * session, so the browser-only gates stay closed and it is never a VERIFIED owner.
 */
import { Router, type Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import {
  agentLevel,
  levelAtLeast,
  multiplayerAgentsEnabled,
  recordAgentAudit,
  type AgentLevel,
} from '../services/agent-chat/agent-access.js'
import { botWorkspacesFor } from '../services/agent-chat/bot-workspaces.js'
import { findAgent, listAgents, listMessages, submitMessage, ChatBusyError, ChatUnavailableError, type ChatMessageRow } from '../services/agent-chat/engine.js'
import type { ChatAgent } from '../services/agent-chat/agent-defs.js'
import { replyParentOf, resolveLane } from '../services/agent-chat/threads.js'
import { redactChatPaste } from '../services/agent-chat/chat-secret-requests.js'
import { mayReadTeamFeed, teamThread, teamThreadMessages } from '../services/agent-chat/team-feed.js'
import { clip as clipText } from '../../../shared/text.js'

const router: Router = Router()

/** Body cap, same as the web composer. */
export const MCP_MESSAGE_MAX_CHARS = 8000
/** At most this many messages come back from one thread read. */
export const MCP_THREAD_READ_LIMIT = 100
const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,64}$/
/** Thread-read clip: keep the first 4,000 chars, name how many were cut. */
const MSG_CLIP_OPTS = { fitWithinMax: false, suffix: (omitted: number) => `… [+${omitted} chars]` }

function notFound(res: Response, slug: unknown): void {
  res.status(404).json({ error: `No agent "${String(slug)}" on this install` })
}

/** Only an agent key (or MCP OAuth token), with the switch on. */
function guard(req: AuthRequest, res: Response): boolean {
  if (req.authVia !== 'agent_api_key' || !req.agentKey || typeof req.user?.id !== 'number') {
    res.status(403).json({ error: 'This door is for agent keys. In the app, use the chat.', code: 'agent_key_only' })
    return false
  }
  if (!multiplayerAgentsEnabled()) {
    res.status(409).json({ error: 'Messaging agents from another AI client is not switched on for this install.', code: 'multiplayer_disabled' })
    return false
  }
  return true
}

function personRole(userId: number): string {
  return (getDb().prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined)?.role ?? 'member'
}

/** The person's level on the agent, narrowed by the key's workspace list. 'none' = not usable through this key. */
function keyLevel(req: AuthRequest, slug: string): AgentLevel {
  const userId = req.user!.id
  const level = agentLevel(slug, userId)
  if (level === 'none') return 'none'
  const keyWs = req.agentKey!.workspaces
  if (keyWs) {
    const usable = botWorkspacesFor({ id: userId, role: personRole(userId) }, slug)
    if (!usable.some(w => keyWs.includes(w))) return 'none'
  }
  return level
}

function agentFor(req: AuthRequest, res: Response, min: AgentLevel): ChatAgent | null {
  const slug = String(req.params.slug)
  const a = findAgent(slug)
  if (!a || !levelAtLeast(keyLevel(req, a.slug), min)) { notFound(res, req.params.slug); return null }
  return a
}

function keyLabel(req: AuthRequest): string {
  return String(req.agentKey!.label || 'Agent key').replace(/[\r\n]+/g, ' ').slice(0, 80)
}

router.get('/mcp/agents', (req: AuthRequest, res) => {
  if (!guard(req, res)) return
  const { agents } = listAgents()
  const out = agents
    .map(a => ({ a, level: keyLevel(req, a.slug) }))
    .filter(x => x.level !== 'none')
    .map(({ a, level }) => ({ slug: a.slug, name: a.name, description: a.description ?? null, level, can_message: levelAtLeast(level, 'member') }))
  res.json({ agents: out })
})

router.post('/mcp/agents/:slug/messages', async (req: AuthRequest, res) => {
  if (!guard(req, res)) return
  const a = agentFor(req, res, 'member')
  if (!a) return
  const userId = req.user!.id
  const raw = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
  if (!raw) { res.status(400).json({ error: 'text is required', code: 'bad_text' }); return }
  if (raw.length > MCP_MESSAGE_MAX_CHARS) { res.status(400).json({ error: 'Message is too long (8,000 characters max)', code: 'too_long' }); return }
  const idem = req.body?.idempotency_key
  if (idem !== undefined && idem !== null && (typeof idem !== 'string' || !IDEMPOTENCY_RE.test(idem))) {
    res.status(400).json({ error: 'idempotency_key must be 8-64 letters, digits, "-" or "_"', code: 'bad_idempotency_key' })
    return
  }
  let lane
  try {
    lane = resolveLane(userId, a.slug, req.body?.thread_id)
  } catch {
    // A thread that is not this person's own answers like a missing one.
    res.status(404).json({ error: 'No such thread', code: 'thread_not_found' })
    return
  }
  // No thread given = the message opens its own reply thread (it shows in the main
  // chat with its sender, and the answer goes in the thread), as on a Team agent.
  const autoThread = lane.kind === 'main'
  // Keys pasted into the message are dropped before anything is stored (obj 902617).
  const text = redactChatPaste(raw, []).text
  const username = req.user!.username
  const label = `${keyLabel(req)}, acting for ${username}`
  const key = req.agentKey!
  try {
    const r = await submitMessage({
      userId,
      username,
      agent: a,
      text,
      lane,
      clientMsgId: typeof idem === 'string' ? idem : undefined,
      autoThread,
      ownerBrowser: false,
      browserSession: false,
      sender: {
        kind: 'outside_agent',
        user_id: userId,
        label,
        via: 'mcp',
        via_key_id: key.oauthGrantId ? null : key.id,
        via_client_id: key.oauthGrantId ? `oauth-grant:${key.oauthGrantId}` : null,
      },
      outsideAgent: { label: keyLabel(req), person: username },
    })
    const userRow = r.messages.find((m: ChatMessageRow) => m.role === 'user') ?? r.messages[0]
    const threadId = r.autoThread?.thread_id ?? (lane.kind === 'thread' ? lane.id : null)
    recordAgentAudit({
      slug: a.slug, event: 'message_sent', actor_user_id: userId, actor_kind: 'outside_agent', acting_for_user_id: userId,
      via: 'mcp', via_key_id: key.oauthGrantId ? null : key.id, via_client_id: key.oauthGrantId ? `oauth-grant:${key.oauthGrantId}` : null,
      thread_id: threadId, message_id: userRow?.id ?? null, detail: { label: keyLabel(req) },
    })
    res.status(r.queued || r.background ? 202 : 200).json({
      message_id: userRow?.id ?? null,
      thread_id: threadId,
      status: r.duplicate ? 'duplicate' : r.queued ? 'queued' : r.background ? 'working' : 'answered',
    })
  } catch (err) {
    if (err instanceof ChatBusyError) { res.status(409).json({ error: err.message, code: 'busy' }); return }
    if (err instanceof ChatUnavailableError) { res.status(503).json({ error: err.message, code: 'unavailable' }); return }
    console.error('[agent-chat-mcp] send failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'That did not work. Try again.' })
  }
})

router.get('/mcp/agents/:slug/threads/:id', (req: AuthRequest, res) => {
  if (!guard(req, res)) return
  const a = agentFor(req, res, 'viewer')
  if (!a) return
  const userId = req.user!.id
  const threadId = Number(req.params.id)
  const after = Number(req.query.after) || 0
  // The person's own thread: their lane.
  let lane = null
  try { lane = resolveLane(userId, a.slug, threadId) } catch { lane = null }
  if (lane && lane.kind === 'thread') {
    const rows = listMessages(userId, a.slug, { afterId: after, lane, limit: MCP_THREAD_READ_LIMIT })
    // A reply thread hangs off a message in the main chat: that message comes first.
    const parent = replyParentOf(userId, a.slug, lane)
    const head = parent && parent.id > after ? [{ id: parent.id, role: parent.role, content: clipText(parent.content, 4000, MSG_CLIP_OPTS), created_at: parent.created_at }] : []
    res.json({
      thread_id: threadId,
      messages: [
        ...head,
        ...rows.filter(m => m.role === 'user' || m.role === 'assistant').map(m => ({ id: m.id, role: m.role, content: clipText(m.content, 4000, MSG_CLIP_OPTS), created_at: m.created_at })),
      ],
    })
    return
  }
  // A teammate's thread on a Team agent the person may read.
  if (mayReadTeamFeed(a.slug, userId) && teamThread(a.slug, threadId)) {
    const rows = teamThreadMessages(a.slug, a.name, threadId, { afterId: after, limit: MCP_THREAD_READ_LIMIT }) ?? []
    res.json({
      thread_id: threadId,
      messages: rows.filter(m => m.role === 'user' || m.role === 'assistant').map(m => ({ id: m.id, role: m.role, content: clipText(m.content, 4000, MSG_CLIP_OPTS), sender: m.sender, created_at: m.created_at })),
    })
    return
  }
  res.status(404).json({ error: 'No such thread', code: 'thread_not_found' })
})

export default router
