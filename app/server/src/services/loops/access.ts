/**
 * Who may see and change which loop (obj 902218, card 2 of docs/design/LOOPS.md §5.1, §10).
 *
 * The REST routes (`routes/loops.ts`) and, later, the chat tools (card 4) and
 * the High Agency wake routes (card 5) all decide through this file, so the
 * rule is written once.
 *
 * | caller                                | sees                                                    | acts as |
 * |---------------------------------------|---------------------------------------------------------|---------|
 * | admin (browser cookie or bearer)      | every loop                                               | person  |
 * | member, `all` card visibility          | every loop of that workspace                             | person  |
 * | member, own-cards visibility           | loops they asked for, or that link a card they can open  | person  |
 * | named agent key with a workspace list  | as its person, narrowed to the key's workspace list      | its person, or `as_bot` (checked) |
 * | named agent key with no workspace list | exactly its person's view (obj 902335): an admin's key    | its person, or `as_bot` (checked) |
 * |                                        | every workspace that exists, a member's key only the      |         |
 * |                                        | workspaces they are in (the same as /api/objectives)      |         |
 * | legacy per-user key                    | as its person                                            | its person, or `as_bot` |
 * | card session / card browser token      | refused: card workers use the internal mirror (card 4/5) | —       |
 *
 * A loop outside the caller's view is a 404, never a 403, so its existence
 * does not leak (§10.1). `as_bot` (§5.1, §10.3) is accepted from a KEY only:
 * the bot must be an installed chat bot, `botMayUseWorkspace` must allow the
 * loop's workspace, and the key's person must be a member there. The bot's
 * workspace list is folded into the view, so a key acting as a bot never sees
 * a loop that bot could not work on. Bot Full access is not consulted.
 *
 * A key with no workspace list (the shared connector key) is never wider than
 * its person: for a member it is pinned to their memberships, exactly as
 * {@link loopViewerForBot} pins an unrestricted bot. Writes still pass
 * {@link personMayActIn} (and the `as_bot` checks) per workspace.
 *
 * Nothing here writes.
 */
import type Database from 'better-sqlite3'
import type { AuthRequest } from '../../middleware/auth.js'
import { authenticatedViaCookie } from '../../lib/message-provenance.js'
import { visibilityClauseFor, type ControlUser, type VisibilityMembership } from '../../lib/agent-control.js'
import { installedChatBots } from '../bots/card-owner.js'
import { botMayUseWorkspace, botWorkspaceAllowlist } from '../agent-chat/bot-workspaces.js'
import type { LoopRow } from '../../../../shared/loops.js'
import type { LoopActor } from './core.js'

type Db = Database.Database

/** The bot lookups, injectable so tests need no agent files. */
export interface LoopBotDeps {
  /** Chat slugs of every installed chat bot. */
  installedBotSlugs: () => string[]
  botMayUseWorkspace: (slug: string, workspace: string) => boolean
  /** null = unrestricted (a bot that predates access lists). */
  botWorkspaceAllowlist: (slug: string) => string[] | null
}

export const defaultLoopBotDeps: LoopBotDeps = {
  installedBotSlugs: () => installedChatBots().map(b => b.slug),
  botMayUseWorkspace: (slug, ws) => botMayUseWorkspace(slug, ws),
  botWorkspaceAllowlist: slug => botWorkspaceAllowlist(slug),
}

export interface LoopMembership extends VisibilityMembership {
  role?: string | null
}

/** Who is looking, already narrowed to every limit that applies. */
export interface LoopViewer {
  userId: number
  /** Install role. An admin's key keeps the admin view, narrowed by `allow`. */
  role: string
  memberships: LoopMembership[]
  /** Key workspace list ∩ the `as_bot` bot's list. null = no extra limit. */
  allow: string[] | null
  /** The checked `as_bot`, or null when acting as the person. */
  bot: string | null
}

export type LoopCallerResult =
  | { ok: true; viewer: LoopViewer; actor: LoopActor }
  | { ok: false; status: number; code: string; error: string }

const refuse = (status: number, code: string, error: string): LoopCallerResult => ({ ok: false, status, code, error })

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function membershipsOf(db: Db, userId: number): LoopMembership[] {
  return db.prepare('SELECT workspace, role, objective_visibility FROM user_workspaces WHERE user_id = ? ORDER BY workspace').all(userId) as LoopMembership[]
}

function intersect(a: string[] | null, b: string[] | null): string[] | null {
  if (a === null) return b === null ? null : [...b]
  if (b === null) return [...a]
  return a.filter(x => b.includes(x))
}

/** Signed in to the web app with the httpOnly cookie, not a key or a bearer token. */
export function isBrowserPerson(req: AuthRequest): boolean {
  return !!req.user && !req.agentKey && !req.sessionFile && !req.cardBrowser && authenticatedViaCookie(req)
}

/**
 * Resolve the caller of a `/api/loops` request: the view it gets and the actor
 * its writes are recorded as. `asBotRaw` is the request's `as_bot`.
 */
export function loopCallerForRequest(req: AuthRequest, asBotRaw: unknown, db: Db, deps: LoopBotDeps = defaultLoopBotDeps): LoopCallerResult {
  const user = req.user
  if (!user) return refuse(401, 'auth_required', 'Authentication required')
  if (req.sessionFile || req.cardBrowser || req.authVia === 'session_token' || req.authVia === 'card_browser') {
    return refuse(403, 'use_internal_route', 'A card session reads its loop through /api/internal/objectives/:id/loop with its own token')
  }
  const key = req.agentKey ?? null
  const keyId = key ? key.id : null
  const keyLabel = key ? key.label : req.authVia === 'legacy_api_key' ? 'legacy API key' : null
  const memberships = user.role === 'admin' ? [] : membershipsOf(db, user.id)
  // A key's workspace list narrows the person's view. A key with NO list (obj 902335) acts as its
  // person: an admin's key sees every workspace (as on /api/objectives), a member's key is pinned
  // to the workspaces the member is in, so it can never reach further than the person.
  let allow: string[] | null = key
    ? key.workspaces !== null ? [...key.workspaces] : user.role === 'admin' ? null : memberships.map(m => m.workspace)
    : null

  let bot: string | null = null
  const asBot = typeof asBotRaw === 'string' ? asBotRaw.trim() : asBotRaw == null ? '' : null
  if (asBot === null) return refuse(400, 'invalid_input', 'as_bot must be a bot chat slug')
  if (asBot) {
    if (req.authVia !== 'agent_api_key' && req.authVia !== 'legacy_api_key') {
      return refuse(400, 'as_bot_needs_key', 'as_bot is for an agent key acting for a bot. In the app you act as yourself.')
    }
    if (!SLUG_RE.test(asBot)) return refuse(400, 'invalid_input', 'as_bot must be a bot chat slug (lowercase letters, digits and dashes)')
    if (!deps.installedBotSlugs().includes(asBot)) return refuse(403, 'bot_refused', `No bot "${asBot}" is installed on this install`)
    bot = asBot
    allow = intersect(allow, deps.botWorkspaceAllowlist(asBot))
  }

  const viewer: LoopViewer = { userId: user.id, role: user.role, memberships, allow, bot }
  const actor: LoopActor = bot
    ? { type: 'bot', slug: bot, actsForUserId: user.id, keyId, keyLabel }
    : { type: 'person', userId: user.id, keyId, keyLabel }
  return { ok: true, viewer, actor }
}

function controlUser(v: LoopViewer): ControlUser {
  return { id: v.userId, role: v.role, allowWorkspaces: v.allow }
}

/** Card visibility for this viewer (alias `o`), optionally pinned to one workspace. null = sees no card. */
export function cardVisibility(v: LoopViewer, workspace?: string): { sql: string; params: unknown[] } | null {
  return visibilityClauseFor(controlUser(v), v.memberships, workspace)
}

/**
 * SQL predicate (alias `l`) for the loops this viewer may see; null when it
 * sees none. `workspace` pins it to one workspace.
 */
export function loopVisibility(v: LoopViewer, workspace?: string): { sql: string; params: unknown[] } | null {
  if (v.allow) {
    if (v.allow.length === 0) return null
    if (workspace && !v.allow.includes(workspace)) return null
  }
  const allowSql = v.allow ? ` AND l.workspace IN (${v.allow.map(() => '?').join(',')})` : ''
  const allowParams = v.allow ? [...v.allow] : []
  const wsSql = workspace ? ' AND l.workspace = ?' : ''
  const wsParams = workspace ? [workspace] : []

  if (v.role === 'admin') {
    return { sql: `(1 = 1${allowSql}${wsSql})`, params: [...allowParams, ...wsParams] }
  }
  const mine = v.memberships.filter(m => !workspace || m.workspace === workspace)
  if (mine.length === 0) return null
  const allWs = mine.filter(m => m.objective_visibility === 'all').map(m => m.workspace)
  const ownWs = mine.filter(m => m.objective_visibility !== 'all').map(m => m.workspace)
  const parts: string[] = []
  const params: unknown[] = []
  if (allWs.length) {
    parts.push(`l.workspace IN (${allWs.map(() => '?').join(',')})`)
    params.push(...allWs)
  }
  if (ownWs.length) {
    const cards = cardVisibility(v)
    const cardSql = cards
      ? ` OR EXISTS (SELECT 1 FROM loop_cards lc JOIN objectives o ON o.id = lc.objective_id
                     WHERE lc.loop_id = l.id AND o.deleted_at IS NULL AND ${cards.sql})`
      : ''
    parts.push(`(l.workspace IN (${ownWs.map(() => '?').join(',')}) AND (l.requested_by_user_id = ?${cardSql}))`)
    params.push(...ownWs, v.userId, ...(cards ? cards.params : []))
  }
  return { sql: `((${parts.join(' OR ')})${allowSql}${wsSql})`, params: [...params, ...allowParams, ...wsParams] }
}

/** The loop, when this viewer may see it; else null (the route answers 404). */
export function visibleLoop(db: Db, v: LoopViewer, loopId: number): LoopRow | null {
  if (!Number.isSafeInteger(loopId) || loopId <= 0) return null
  const vis = loopVisibility(v)
  if (!vis) return null
  return (db.prepare(`SELECT l.* FROM loops l WHERE l.id = ? AND ${vis.sql}`).get(loopId, ...vis.params) as LoopRow | undefined) ?? null
}

/** Card ids (of `ids`) this viewer may open in `workspace`. */
export function visibleCardIds(db: Db, v: LoopViewer, ids: number[], workspace: string): Set<number> {
  const out = new Set<number>()
  const vis = cardVisibility(v, workspace)
  if (!vis || ids.length === 0) return out
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const rows = db.prepare(
      `SELECT o.id FROM objectives o WHERE o.id IN (${chunk.map(() => '?').join(',')}) AND o.deleted_at IS NULL AND ${vis.sql}`,
    ).all(...chunk, ...vis.params) as Array<{ id: number }>
    for (const r of rows) out.add(r.id)
  }
  return out
}

function workspaceExists(db: Db, ws: string): boolean {
  try { return !!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(ws) } catch { return false }
}

/** May the viewer's PERSON act in this workspace (member, or an install admin for a workspace that exists)? */
export function personMayActIn(db: Db, v: LoopViewer, workspace: string): boolean {
  if (v.allow && !v.allow.includes(workspace)) return false
  if (v.role === 'admin') return workspaceExists(db, workspace)
  return v.memberships.some(m => m.workspace === workspace)
}

/**
 * The §10.3 check for any bot named on a loop (the acting bot, a helper, a
 * handoff target, a person's `owner_bot`): installed, and allowed in the
 * workspace. Returns a refusal reason or null — the `BotCheck` shape the
 * service takes.
 */
export function loopBotRefusal(slug: string, workspace: string, deps: LoopBotDeps = defaultLoopBotDeps): string | null {
  if (!deps.installedBotSlugs().includes(slug)) return `No bot "${slug}" is installed on this install`
  if (!deps.botMayUseWorkspace(slug, workspace)) return `Bot "${slug}" may not work in workspace ${workspace}`
  return null
}

/**
 * Before any write: the person may act in the loop's workspace, and an acting
 * bot passes {@link loopBotRefusal}. Returns a refusal reason or null. (Owner /
 * helper rules are the service's.)
 */
export function writeRefusal(db: Db, v: LoopViewer, workspace: string, deps: LoopBotDeps = defaultLoopBotDeps): string | null {
  if (!personMayActIn(db, v, workspace)) return `You may not act in workspace ${workspace}`
  if (v.bot) return loopBotRefusal(v.bot, workspace, deps)
  return null
}

/**
 * The view of a chat bot acting for a person (obj 902221, card 4: chat tools,
 * the prompt block, loop wakes): the person's own view, narrowed to the bot's
 * workspace list (`botWorkspaceAllowlist`; null = an unrestricted bot) and, in a
 * wake, to that wake's one workspace. The acting bot is the server-derived chat
 * bot, never a model argument. null when the person no longer exists.
 */
export function loopViewerForBot(
  db: Db,
  p: { userId: number; slug: string; workspaces?: string[] | null },
  deps: LoopBotDeps = defaultLoopBotDeps,
): LoopViewer | null {
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(p.userId) as { id: number; role: string } | undefined
  if (!user) return null
  const memberships = user.role === 'admin' ? [] : membershipsOf(db, user.id)
  let allow = intersect(deps.botWorkspaceAllowlist(p.slug), p.workspaces ?? null)
  // An unrestricted bot still sees only what its person sees: no wider than the board.
  if (allow === null && user.role !== 'admin') allow = memberships.map(m => m.workspace)
  return { userId: user.id, role: user.role, memberships, allow, bot: p.slug }
}
