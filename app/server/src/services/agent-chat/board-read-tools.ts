/**
 * Read-only board tools and workspace visibility helpers for chat agents
 * (obj 900623, obj 900797, obj 901277, obj 902219).
 *
 * Reads use the board's own visibility rule (`visibilityClause`), re-reading
 * the user's role from the DB on every call and intersecting with the bot's
 * workspace allowlist.
 */
import { reviewStateLabel, reviewVerdictShown, runStopOf } from '../../../../shared/run-stop.js'
import { getDb } from '../../db/index.js'
import { validateOwnerBot } from '@operationkit/shared'
import { getDefaultModelId } from '../model-registry.js'
import { resolveBot } from '../bots/bot-registry.js'
import { cardModelForBot } from './bot-card-model.js'
import { buildAttention, oneLine, visibilityClause, type ControlUser } from '../../lib/agent-control.js'
import type { ChatAgent } from './agent-defs.js'
import { botMayUseWorkspace, botWorkspaceAllowlist, botWorkspacesFor, personWorkspaces } from './bot-workspaces.js'
import { fullAccessActive, protectedCardRefusal } from './bot-full-access.js'
import { cardDecisionsForBot, cardOwnerAndGrants, cardThreadForBot, holdView, type BotCardOwner, type BotDecisionView, type BotThreadEntry } from './card-context.js'
import { appRoutesSummary, searchAppMap } from './app-routes-tool.js'
import {
  BLOCKED_FILTER,
  LIST_DEFAULT,
  LIST_MAX,
  LIST_STATUS_FILTERS,
  OPEN_STATUSES,
  ToolUseError,
  cardUrl,
  type ToolContext,
  type ToolOutcome,
} from './tool-types.js'

export interface ChatCardStatus { id: number; title: string; status: string; summary: string | null; pr_url: string | null; updated_at: string; url: string }

/**
 * Who is chatting, as the board's visibility rule needs them, narrowed to the
 * workspaces this BOT is granted (obj 900797): `allowWorkspaces` is the same
 * allowlist an agent key's workspace scope uses, so every board read
 * (visibilityClause, buildAttention) is the person's view ∩ the bot's list.
 * null = no such user.
 */
export function boardUser(ctx: Pick<ToolContext, 'userId'> & { agent?: Pick<ChatAgent, 'slug'> }): ControlUser | null {
  const row = getDb().prepare('SELECT id, role FROM users WHERE id = ?').get(ctx.userId) as { id: number; role: string } | undefined
  if (!row) return null
  return { id: row.id, role: row.role, allowWorkspaces: ctx.agent ? botWorkspaceAllowlist(ctx.agent.slug) : null }
}

/** Workspaces the person can read cards in (admins: every workspace on the install), narrowed to the bot's list. */
export function visibleWorkspaces(user: ControlUser): string[] {
  // The person side of the one person ∩ bot rule (bot-workspaces.ts, obj 902483).
  const all = personWorkspaces({ id: user.id, role: user.role })
  return user.allowWorkspaces ? all.filter(w => user.allowWorkspaces!.includes(w)) : all
}

/**
 * Workspaces a chat card may be filed in: member (or admin) AND granted to the
 * bot. An unrestricted bot (predates access lists) keeps its old behaviour:
 * only the chat's own workspace.
 */
export function writableWorkspaces(user: ControlUser, chatWorkspace: string): string[] {
  if (!user.allowWorkspaces) return chatWorkspace ? [chatWorkspace] : []
  return visibleWorkspaces(user)
}

/**
 * The workspaces this bot may work in WITH this person (person ∩ bot list), for
 * the system prompt — never names a workspace the person cannot see. null =
 * an unrestricted bot (no list to state).
 */
export function botWorkspacesForPerson(userId: number, agentSlug: string): string[] | null {
  const user = boardUser({ userId, agent: { slug: agentSlug } })
  if (!user) return []
  if (!user.allowWorkspaces) return null
  return botWorkspacesFor(user, agentSlug)
}

/**
 * The workspaces a bot's knowledge folders may be remapped into for THIS person
 * (knowledge-folders.ts): the bot's granted workspaces — every workspace for an
 * unrestricted bot — ∩ the workspaces the person may reach (admins: all). No
 * such user = none. Re-read per call, so a removed membership applies at once.
 */
export function kbWorkspacesForChat(userId: number | undefined, agentSlug: string): string[] {
  return userId === undefined ? [] : botWorkspacesFor(userId, agentSlug)
}

/** Validate an optional workspace argument against what the person — and this bot — may read. */
export function workspaceArg(user: ControlUser, raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const ws = String(raw).trim()
  if (!ws || ws === 'all') return undefined
  if (user.role === 'admin' && !user.allowWorkspaces) return ws
  const mine = visibleWorkspaces(user)
  // Same answer whether or not the workspace exists: no existence oracle.
  if (!mine.includes(ws)) throw new ToolUseError(`You can't see the "${ws}" board from this chat. Boards you can see here: ${mine.join(', ') || '(none)'}.`)
  return ws
}

export interface BoardCard {
  id: number
  title: string
  status: string
  workspace: string
  has_blockers: boolean
  /** The AI review verdict. obj 904958: null when the runner stopped the card (a stop is not a verdict). */
  ai_review_verdict: string | null
  /** obj 904958: the review state in plain words: `pass` / `fail` / `blocked` / `not reviewed`, or the runner stop sentence. */
  review_state: string
  /** obj 904958: set when the runner stopped the card (time limit, cost limit): the plain sentence. */
  stopped: string | null
  pr_url: string | null
  updated_at: string
  url: string
  /** True when this chat filed the card. */
  from_this_chat: boolean
}

export interface BoardRow { id: number; title: string; status: string; workspace: string; has_blockers: number; ai_review_verdict: string | null; ai_review_findings: string | null; blocked_reason: string | null; stop_detail: string | null; pr_url: string | null; updated_at: string; mine: number }

const BOARD_ROW_SQL = `o.id, o.title, o.status, o.workspace, o.has_blockers, o.ai_review_verdict, substr(o.ai_review_findings, 1, 200) AS ai_review_findings, o.blocked_reason, o.stop_detail, o.pr_url, o.updated_at,
  EXISTS (SELECT 1 FROM agent_chat_cards c WHERE c.objective_id = o.id AND c.user_id = ? AND c.agent_slug = ?) AS mine`

export function toBoardCard(r: BoardRow): BoardCard {
  return {
    id: r.id,
    title: oneLine(r.title, 160) ?? '',
    status: r.status,
    workspace: r.workspace,
    has_blockers: Number(r.has_blockers) > 0,
    ai_review_verdict: reviewVerdictShown(r),
    review_state: reviewStateLabel(r),
    stopped: runStopOf(r)?.text ?? null,
    pr_url: r.pr_url ?? null,
    updated_at: r.updated_at,
    url: cardUrl(r.id),
    from_this_chat: Number(r.mine) > 0,
  }
}

export interface BoardList {
  /** What was read, in words the model can repeat. */
  scope: string
  workspaces: string[]
  /** Cards per status over everything that matched (not just the returned page); `blocked` = blocker raised. */
  counts: Record<string, number>
  total: number
  cards: BoardCard[]
  truncated: boolean
  /** True only when the board really has no matching card the person can see. */
  empty: boolean
  note?: string
}

/** Cards on the real board that `ctx`'s person can see. Read-only. */
export function listBoardCards(
  ctx: Pick<ToolContext, 'userId' | 'agent'>,
  opts: { workspace?: unknown; status?: unknown; limit?: unknown } = {},
): BoardList {
  const user = boardUser(ctx)
  if (!user) throw new ToolUseError('Your account was not found.')
  const workspace = workspaceArg(user, opts.workspace)
  const status = opts.status === undefined || opts.status === null || opts.status === '' ? undefined : String(opts.status)
  if (status && !(LIST_STATUS_FILTERS as readonly string[]).includes(status)) {
    throw new ToolUseError(`status must be one of ${LIST_STATUS_FILTERS.join(', ')}.`)
  }
  const n = Math.floor(Number(opts.limit))
  const limit = Number.isFinite(n) && n > 0 ? Math.min(LIST_MAX, n) : LIST_DEFAULT
  const workspaces = workspace ? [workspace] : visibleWorkspaces(user)
  const what = status ? `"${status}" cards` : 'open cards (planning, queue, working, ai_review, review)'
  const where_ = workspace ? `the ${workspace} board` : `the boards you can see (${workspaces.join(', ') || 'none'})`
  const scope = `${what} on ${where_}`

  const vis = visibilityClause(user, workspace)
  if (!vis) {
    return {
      scope, workspaces, counts: {}, total: 0, cards: [], truncated: false, empty: true,
      note: user.allowWorkspaces && user.allowWorkspaces.length === 0
        ? 'This bot has not been granted any workspace, so there is no board it may read. An admin grants workspaces on the bot\'s settings panel.'
        : 'You are not a member of any workspace this bot may use, so there is no board to read.',
    }
  }
  let statusSql: string
  let statusParams: unknown[]
  if (status === BLOCKED_FILTER) {
    statusSql = `o.has_blockers = 1 AND o.status NOT IN ('done', 'cancelled')`
    statusParams = []
  } else if (status) {
    statusSql = 'o.status = ?'
    statusParams = [status]
  } else {
    statusSql = `o.status IN (${OPEN_STATUSES.map(() => '?').join(',')})`
    statusParams = OPEN_STATUSES
  }
  const where = `o.deleted_at IS NULL AND ${statusSql} AND ${vis.sql}`
  const db = getDb()
  const countRows = db
    .prepare(`SELECT o.status AS status, COUNT(*) AS n, SUM(CASE WHEN o.has_blockers = 1 THEN 1 ELSE 0 END) AS blocked FROM objectives o WHERE ${where} GROUP BY o.status`)
    .all(...statusParams, ...vis.params) as { status: string; n: number; blocked: number | null }[]
  const counts: Record<string, number> = {}
  let total = 0
  let blocked = 0
  for (const r of countRows) {
    counts[r.status] = r.n
    total += r.n
    blocked += Number(r.blocked) || 0
  }
  if (blocked > 0) counts.blocked = blocked
  const rows = db
    .prepare(`SELECT ${BOARD_ROW_SQL} FROM objectives o WHERE ${where} ORDER BY o.updated_at DESC, o.id DESC LIMIT ?`)
    .all(ctx.userId, ctx.agent.slug, ...statusParams, ...vis.params, limit) as BoardRow[]
  const out: BoardList = { scope, workspaces, counts, total, cards: rows.map(toBoardCard), truncated: total > rows.length, empty: total === 0 }
  if (out.empty) out.note = `There are no ${scope}. This is the real board, not just cards from this chat.`
  else if (out.truncated) out.note = `Showing the ${rows.length} most recently updated of ${total}. Use counts for totals; pass status or workspace to see the rest.`
  return out
}

/**
 * obj 902219 — the loop a bot may raise a loop-only decision on: it exists, is
 * open or in review, sits in a workspace both the person and this bot may use,
 * and the bot is its owner or an active helper. Anything else reads as "not
 * found" (its existence never leaks).
 */
export function loopForRaise(ctx: Pick<ToolContext, 'userId' | 'agent'>, loopId: number): { id: number; workspace: string; owner_bot: string } {
  const notFound = () => new ToolUseError(`Loop L-${loopId} is not one you work on.`)
  if (!Number.isInteger(loopId) || loopId <= 0) throw new ToolUseError('loop_id must be a loop number.')
  const user = boardUser(ctx)
  if (!user) throw notFound()
  const db = getDb()
  const loop = db.prepare('SELECT id, workspace, owner_bot, state FROM loops WHERE id = ?').get(loopId) as
    | { id: number; workspace: string; owner_bot: string; state: string }
    | undefined
  if (!loop || !visibleWorkspaces(user).includes(loop.workspace) || !botMayUseWorkspace(ctx.agent.slug, loop.workspace)) throw notFound()
  const helper = db.prepare('SELECT 1 FROM loop_bots WHERE loop_id = ? AND bot_slug = ? AND removed_at IS NULL').get(loop.id, ctx.agent.slug)
  if (loop.owner_bot !== ctx.agent.slug && !helper) throw notFound()
  if (loop.state !== 'open' && loop.state !== 'review') throw new ToolUseError(`Loop L-${loop.id} is ${loop.state}; nothing is decided on it until a person reopens it.`)
  return loop
}

interface CardExtraRow { queue_hold: string | null; blocked_by: number | null; owner_bot: string | null; agent_context: string | null; session_id: string | null }

/** What get_objective adds on top of the board row (obj 901277). */
export interface CardContextExtras {
  queue_hold: string | null
  blocked_by: number | null
  owner_bot: string | null
  owner_grants: BotCardOwner['owner_grants']
  decisions: BotDecisionView[]
  recent_thread: BotThreadEntry[]
}

/** One card, only if the person could open it on the board. Read-only. */
export function getBoardCard(
  ctx: Pick<ToolContext, 'userId' | 'agent'>,
  id: number,
): BoardCard & { summary: string | null; ai_review_findings: string | null } & CardContextExtras {
  const notFound = () => new ToolUseError(`Card #${id} is not on a board you can see.`)
  if (!Number.isInteger(id) || id <= 0) throw new ToolUseError('id must be a card number.')
  const user = boardUser(ctx)
  if (!user) throw notFound()
  const vis = visibilityClause(user)
  if (!vis) throw notFound()
  const row = getDb()
    .prepare(
      `SELECT ${BOARD_ROW_SQL}, substr(o.last_session_summary, 1, 1500) AS summary, substr(o.ai_review_findings, 1, 800) AS ai_review_findings,
              o.queue_hold, o.blocked_by, o.owner_bot, o.agent_context, o.session_id
         FROM objectives o WHERE o.id = ? AND o.deleted_at IS NULL AND ${vis.sql}`,
    )
    .get(ctx.userId, ctx.agent.slug, id, ...vis.params) as (BoardRow & CardExtraRow & { summary: string | null; ai_review_findings: string | null }) | undefined
  // A missing card and a card in someone else's workspace read the same.
  if (!row) throw notFound()
  const db = getDb()
  // obj 901277: enough for ANY bot to answer "what did the owner choose on #N",
  // "is it still held" and "who owns it" — without Full access.
  const { owner_bot, owner_grants } = cardOwnerAndGrants(db, { id: row.id, workspace: row.workspace, owner_bot: row.owner_bot, agent_context: row.agent_context })
  return {
    ...toBoardCard(row),
    summary: row.summary ?? null,
    ai_review_findings: row.ai_review_findings ?? null,
    ...holdView(row.queue_hold, row.blocked_by),
    owner_bot,
    owner_grants,
    decisions: cardDecisionsForBot(db, row.id, { full: false }),
    recent_thread: cardThreadForBot(db, { id: row.id, session_id: row.session_id }, { limit: 5, maxChars: 400 }),
  }
}

/** Card chips for chat messages: only cards the person can still see on the board, in a workspace the bot may still use. */
export function visibleCardStatuses(userId: number, ids: number[], agentSlug?: string): ChatCardStatus[] {
  if (ids.length === 0) return []
  const user = boardUser({ userId, agent: agentSlug ? { slug: agentSlug } : undefined })
  if (!user) return []
  const vis = visibilityClause(user)
  if (!vis) return []
  const rows = getDb()
    .prepare(
      `SELECT o.id, o.title, o.status, o.last_session_summary AS summary, o.pr_url, o.updated_at
         FROM objectives o WHERE o.id IN (${ids.map(() => '?').join(',')}) AND o.deleted_at IS NULL AND ${vis.sql}
        ORDER BY o.id DESC`,
    )
    .all(...ids, ...vis.params) as Omit<ChatCardStatus, 'url'>[]
  return rows.map(r => ({ ...r, url: cardUrl(r.id) }))
}

/** "What is waiting on me": the board's attention brief + column counts, same visibility. */
export function boardBriefing(
  ctx: Pick<ToolContext, 'userId' | 'agent'> & { now?: () => Date },
  opts: { workspace?: unknown; limit?: unknown } = {},
) {
  const user = boardUser(ctx)
  if (!user) throw new ToolUseError('Your account was not found.')
  const workspace = workspaceArg(user, opts.workspace)
  const n = Math.floor(Number(opts.limit))
  const limit = Number.isFinite(n) && n > 0 ? Math.min(50, n) : 20
  const brief = buildAttention(getDb(), user, { workspace, limit, now: ctx.now?.() })
  const board = listBoardCards(ctx, { workspace, limit: 1 })
  return {
    as_of: brief.as_of,
    scope: board.scope,
    workspaces: board.workspaces,
    columns: board.counts,
    open_total: board.total,
    waiting_on_you: brief.items.map(i => ({ ...i, url: cardUrl(i.id) })),
    waiting_counts: brief.counts,
    truncated: brief.truncated,
    empty: board.empty,
    note: board.empty
      ? board.note
      : brief.items.length === 0
        ? `Nothing needs a decision right now, but ${board.total} open card(s) are on the board.`
        : undefined,
  }
}

export function runGetObjectiveTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const id = Number(args.id)
  // obj 900972: a bot with Full access in the card's workspace never reads a
  // card that carries a protected pull request, through this tool either.
  const guarded = Number.isInteger(id) && id > 0
    ? (getDb().prepare('SELECT id, workspace, pr_number, pr_url FROM objectives WHERE id = ? AND deleted_at IS NULL').get(id) as { id: number; workspace: string; pr_number: number | null; pr_url: string | null } | undefined)
    : undefined
  if (guarded && fullAccessActive(ctx.agent.slug, guarded.workspace, ctx.now?.())) {
    const refusal = protectedCardRefusal({ slug: ctx.agent.slug, workspace: guarded.workspace, ability: 'get_objective', card: guarded, actorUserId: ctx.userId })
    if (refusal) throw new ToolUseError(refusal)
  }
  const card = getBoardCard(ctx, id)
  return { result: card, summary: `Checked card #${id} (${card.status})`, objective_id: id }
}

export function runListObjectivesTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const r = listBoardCards(ctx, { workspace: args.workspace, status: args.status, limit: args.limit })
  return { result: r, summary: r.empty ? `Board check: no ${r.scope}` : `Listed ${r.cards.length} of ${r.total} board card(s)` }
}

export function runAppRoutesTool(_ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const r = searchAppMap(args.query)
  return { result: r, summary: appRoutesSummary(r) }
}

export function runBoardBriefingTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const now = ctx.now ?? (() => new Date())
  const r = boardBriefing({ ...ctx, now }, { workspace: args.workspace, limit: args.limit })
  return { result: r, summary: r.empty ? 'Board briefing: no open cards' : `Board briefing: ${r.waiting_on_you.length} waiting on you, ${r.open_total} open` }
}

/**
 * The model a chat-filed card runs on (obj 900948): the filing bot's own model
 * when it is an enabled board model (cardModelForBot), else the registry default.
 */
export function chatCardModel(agent: Pick<ChatAgent, 'model'>): string {
  return cardModelForBot(agent) ?? getDefaultModelId()
}

/**
 * The owner_bot a chat bot OUTSIDE the bot registry puts on its card: its name,
 * else its slug — never a value the bot registry resolves to a registered bot.
 */
export function chatOwnerBotName(agent: Pick<ChatAgent, 'slug' | 'name'>, db: ReturnType<typeof getDb> = getDb()): string | null {
  for (const candidate of [agent.name, agent.slug]) {
    const v = validateOwnerBot(candidate)
    if (!v.ok || typeof v.value !== 'string') continue
    if (resolveBot(v.value, db).ok) continue
    return v.value
  }
  return null
}
