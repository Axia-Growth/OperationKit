/**
 * Running work (obj 901867) — mounted at /api/sessions
 *
 *   GET /?workspace=<slug>   the signed-in person's sessions in that ONE workspace:
 *                            card workers, AI reviews, their own bot chats, and
 *                            any terminal / other-machine session in the registry.
 *
 *   POST /command            { workspace, key, text } — type into one of YOUR sessions
 *                            in that workspace (obj 901868). The wall + audit live in
 *                            services/session-command.ts; delivery is the EXISTING
 *                            route for that kind (card message / bot chat message),
 *                            re-dispatched in-process so all of its guards still apply.
 *   GET  /thread?workspace=&key=   the last lines said in that session, for the panel.
 *
 * The list itself is read-only; only POST /command sends anything, and only
 * through the routes a person already uses on the card page and in the chat.
 *
 * THE WALL. `workspace` is required and must be ONE workspace ('all' is a 400).
 * A member asking for a workspace they do not belong to gets 403; an admin may
 * ask for any workspace that exists (404 otherwise). Everything inside is then
 * pinned to that workspace and the board's visibility rule
 * (services/sessions-introspection.ts). An agent API key and a card-browser
 * session get 403: this is a person's view.
 */
import { Router } from 'express'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { getDb } from '../db/index.js'
import { buildSessions, type SessionsDeps } from '../services/sessions-introspection.js'
import { tmuxSessionAlive } from '../services/session-tmux.js'
import { isAgentChatRunning, listAgents, listMessages, workspaceFor } from '../services/agent-chat/engine.js'
import { MAIN_LANE } from '../services/agent-chat/threads.js'
import type { NextFunction, Request, Response } from 'express'
import { SESSION_COMMAND_MAX_CHARS, type SessionThreadItem, type SessionThreadResponse } from '@operationkit/shared'
import {
  auditSessionCommand,
  cardThreadItems,
  chatThreadItems,
  checkSessionAccess,
  commandChannel,
  noteDeliveryStatus,
  type CommandCaller,
  type SessionTarget,
} from '../services/session-command.js'
import { commandHardStop, hardStopMessage } from '../lib/session-command-hard-stops.js'
import { sessionTokenFromHeaders, verifySessionToken } from '../lib/session-trust.js'
import { listObjectiveThreadSessionIds } from '../services/objective-sessions.js'
import { getSessionOutput } from '../services/stream-parser.js'

const router: Router = Router()

/** The live dependencies; a test swaps them with setSessionsDeps. */
let deps: SessionsDeps = {
  isAlive: sid => tmuxSessionAlive(sid),
  bots: () => listAgents().agents.map(a => ({ slug: a.slug, name: a.name })),
  chatWorkspace: (userId, slug) => workspaceFor(userId, slug),
  chatRunning: (userId, slug) => isAgentChatRunning(userId, slug),
}

export function setSessionsDeps(next: Partial<SessionsDeps>): void {
  deps = { ...deps, ...next }
}

router.get('/', requireAuth, (req: AuthRequest, res) => {
  if (req.authVia === 'agent_api_key' || req.authVia === 'session_token' || req.cardBrowser) {
    res.status(403).json({ error: 'Running work is read in the app by a signed-in person.' })
    return
  }
  const workspace = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : ''
  if (!workspace || workspace === 'all') {
    res.status(400).json({ error: 'Pick one workspace: running work is listed one workspace at a time.' })
    return
  }
  const user = req.user!
  const db = getDb()
  if (user.role === 'admin') {
    if (!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(workspace)) {
      res.status(404).json({ error: `No workspace '${workspace}'` })
      return
    }
  } else if (!userHasWorkspace(user.id, workspace)) {
    res.status(403).json({ error: `No access to workspace '${workspace}'` })
    return
  }
  try {
    res.json(buildSessions(db, { id: user.id, role: user.role }, workspace, deps))
  } catch (err) {
    console.error('[sessions] list failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'That did not load. Try again.' })
  }
})

// ── commanding a session (obj 901868) ──

export interface SessionCommandRouteDeps {
  bots: () => Array<{ slug: string }>
  chatWorkspace: (userId: number, slug: string) => string
  /** Hand the text to the existing route for this kind. Must answer `res`. */
  deliver: (req: AuthRequest, res: Response, target: Exclude<SessionTarget, { kind: 'external' }>, text: string) => void
  /** A card's transcript lines (all of its worker sessions, oldest first). */
  readCard: (cardId: number) => SessionThreadItem[]
  /** This person's main-lane chat with this bot. */
  readChat: (userId: number, slug: string) => SessionThreadItem[]
}

type HandleFn = (req: Request, res: Response, done: (err?: unknown) => void) => void

/**
 * Re-dispatch to the route a person already uses, in-process, as the same
 * request (same cookie, same CSRF/rate-limit/auth middleware, same provenance
 * stamp). So a command from here is exactly a message typed on the card page or
 * in the chat: no new path, no new bypass.
 */
export function redispatchCommand(req: AuthRequest, res: Response, target: Exclude<SessionTarget, { kind: 'external' }>, text: string): void {
  const url = target.kind === 'card' ? `/api/objectives/${target.card.id}/message` : `/api/agent-chat/agents/${encodeURIComponent(target.slug)}/messages`
  req.body = target.kind === 'card' ? { message: text } : { text }
  req.method = 'POST'
  req.url = url
  req.originalUrl = url
  const handle = (req.app as unknown as { handle: HandleFn }).handle.bind(req.app)
  handle(req, res, err => {
    if (res.headersSent) return
    if (err) console.error('[session-command] delivery failed:', err instanceof Error ? err.message : err)
    res.status(err ? 500 : 404).json({ error: 'That session could not take the message. Open it and try there.' })
  })
}

let commandDeps: SessionCommandRouteDeps = {
  bots: () => listAgents().agents.map(a => ({ slug: a.slug })),
  chatWorkspace: (userId, slug) => workspaceFor(userId, slug),
  deliver: redispatchCommand,
  readCard: cardId => {
    const card = getDb().prepare('SELECT id, session_id FROM objectives WHERE id = ?').get(cardId) as { id: number; session_id: string | null } | undefined
    if (!card) return []
    const ids = listObjectiveThreadSessionIds(getDb(), card as Parameters<typeof listObjectiveThreadSessionIds>[1])
    // Only the newest sessions matter for "the last few lines".
    return cardThreadItems(ids.slice(-3).flatMap(id => getSessionOutput(id)))
  },
  readChat: (userId, slug) => chatThreadItems(listMessages(userId, slug, { lane: MAIN_LANE, limit: 60 })),
}

export function setSessionCommandDeps(next: Partial<SessionCommandRouteDeps>): void {
  commandDeps = { ...commandDeps, ...next }
}

function fieldsOf(req: AuthRequest): { workspace: string; key: string } {
  const src = (req.method === 'GET' ? req.query : req.body) as Record<string, unknown> | undefined
  return {
    workspace: typeof src?.workspace === 'string' ? src.workspace.trim() : '',
    key: typeof src?.key === 'string' ? src.key.trim() : '',
  }
}

/**
 * A card's CC_SESSION_TOKEN is refused here BEFORE login is even looked at, and
 * logged with the workspace its card is pinned to — so a card (or a bot acting
 * through one) reaching for a session in another workspace is a recorded
 * `cross_workspace` refusal, not a silent 401.
 */
function refuseCardToken(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = sessionTokenFromHeaders(req.headers as Record<string, string | string[] | undefined>)
  if (!token) {
    next()
    return
  }
  const db = getDb()
  const claims = verifySessionToken(token)
  const row = claims ? (db.prepare('SELECT workspace FROM objectives WHERE id = ?').get(claims.objectiveId) as { workspace: string | null } | undefined) : undefined
  const caller: CommandCaller = { kind: 'card_token', objectiveId: claims?.objectiveId ?? 0, workspace: row?.workspace ?? null, via: 'session_token' }
  const { workspace, key } = fieldsOf(req)
  const r = checkSessionAccess(db, caller, workspace, key, commandDeps)
  if (r.ok) throw new Error('unreachable: a card token is never a person')
  auditSessionCommand(db, { caller, workspace, key, target: r.target, outcome: 'refused', reason: r.code, detail: req.method === 'GET' ? 'read' : null, textChars: 0 })
  res.status(r.status).json({ error: r.error, code: r.code })
}

function callerOf(req: AuthRequest): CommandCaller {
  const u = req.user!
  if (req.authVia === 'session' && !req.cardBrowser && !req.sessionFile && !req.agentKey) return { kind: 'person', id: u.id, role: u.role, via: 'session' }
  return { kind: 'other', userId: u?.id ?? null, via: req.authVia ?? 'unknown' }
}

router.get('/thread', refuseCardToken, requireAuth, (req: AuthRequest, res) => {
  const db = getDb()
  const caller = callerOf(req)
  const { workspace, key } = fieldsOf(req)
  const access = checkSessionAccess(db, caller, workspace, key, commandDeps)
  if (!access.ok) {
    auditSessionCommand(db, { caller, workspace, key, target: access.target, outcome: 'refused', reason: access.code, detail: 'read', textChars: 0 })
    res.status(access.status).json({ error: access.error, code: access.code })
    return
  }
  const t = access.target
  const channel = commandChannel(t)
  try {
    const items = t.kind === 'card' ? commandDeps.readCard(t.card.id) : t.kind === 'chat' ? commandDeps.readChat(req.user!.id, t.slug) : []
    const body: SessionThreadResponse = { key: t.key, workspace: t.workspace, items, can_command: channel.ok, note: channel.ok ? '' : channel.note }
    res.json(body)
  } catch (err) {
    console.error('[session-command] thread read failed:', err instanceof Error ? err.message : err)
    res.status(500).json({ error: 'That did not load. Try again.' })
  }
})

router.post('/command', refuseCardToken, requireAuth, (req: AuthRequest, res) => {
  const db = getDb()
  const caller = callerOf(req)
  const { workspace, key } = fieldsOf(req)
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
  const refused = (status: number, code: Parameters<typeof auditSessionCommand>[1]['reason'], error: string, target: SessionTarget | null, detail: string | null = null) => {
    auditSessionCommand(db, { caller, workspace, key, target, outcome: 'refused', reason: code, detail, textChars: text.length })
    res.status(status).json({ error, code, ...(detail ? { detail } : {}) })
  }
  const access = checkSessionAccess(db, caller, workspace, key, commandDeps)
  if (!access.ok) return refused(access.status, access.code, access.error, access.target)
  const t = access.target
  if (!text) return refused(400, 'bad_request', 'Type a message first.', t)
  if (text.length > SESSION_COMMAND_MAX_CHARS) return refused(400, 'bad_request', `Message is too long (${SESSION_COMMAND_MAX_CHARS.toLocaleString('en-US')} characters max).`, t)
  const channel = commandChannel(t)
  if (!channel.ok || t.kind === 'external') return refused(409, 'no_command_channel', channel.ok ? '' : channel.note, t)
  const stop = commandHardStop(text, t.kind === 'card' ? t.card : null)
  if (stop) return refused(409, 'hard_stop', hardStopMessage(stop), t, stop.key)
  const auditId = auditSessionCommand(db, { caller, workspace, key, target: t, outcome: 'sent', textChars: text.length })
  res.on('finish', () => noteDeliveryStatus(db, auditId, res.statusCode))
  commandDeps.deliver(req, res, t, text)
})

export default router
