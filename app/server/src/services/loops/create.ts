/**
 * Start a loop (obj 902217, docs/design/LOOPS.md §3, §5.1, §8.1).
 *
 * A bot creates loops it owns (the owner is the acting bot, never an argument
 * it could point elsewhere). A person names the owner bot. The requester and
 * the origin pointer/excerpt are SERVER data: the caller copies them from the
 * turn / card / decision that asked, never from model-written arguments.
 *
 * The duplicate guard (idempotency key, near-identical open title) is the REST
 * card's (card 2), on top of this function.
 */
import type Database from 'better-sqlite3'
import { LOOP_ORIGIN_EXCERPT_MAX_CHARS, LOOP_ORIGIN_KINDS, type LoopOriginKind, type LoopRow } from '../../../../shared/loops.js'
import {
  LoopError, checkBotSlug, requiredText, optionalText, nowIso, requireLoop,
  TITLE_MAX, GOAL_MAX, CONTEXT_MAX, WHY_MAX, PLAIN_SUMMARY_MAX, type LoopActor,
} from './core.js'
import { appendLoopEvent } from './events.js'
import { linkCards, type LinkCardsResult } from './cards.js'

type Db = Database.Database

const WORKSPACE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const ORIGIN_REF_MAX = 300

export interface CreateLoopInput {
  actor: LoopActor
  workspace: string
  title: unknown
  goal: unknown
  context?: unknown
  /** Required when a person creates; must equal the acting bot when a bot does. */
  ownerBot?: unknown
  /** Server-derived. Defaults to the acting person; a bot on its own (a wake) leaves it null. */
  requestedByUserId?: number | null
  originKind: LoopOriginKind
  originRef?: string | null
  /** Server-copied asking message; cut to LOOP_ORIGIN_EXCERPT_MAX_CHARS. */
  originExcerpt?: string | null
  /** The bot's one-line reading of why it was asked. */
  originWhy?: unknown
  /** obj 904932: one short plain-language line for people; optional (the title shows when empty). */
  plainSummary?: unknown
  cardIds?: unknown
  includeChildren?: boolean
  /** Extra fields for the `created` event's meta (the REST card's idempotency fingerprint). */
  eventMeta?: Record<string, unknown>
}

export interface CreateLoopResult {
  loop: LoopRow
  cards: LinkCardsResult | null
}

export function createLoop(db: Db, input: CreateLoopInput): CreateLoopResult {
  const actor = input.actor
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  if (!WORKSPACE_RE.test(workspace)) throw new LoopError('invalid_input', 'workspace is required')
  const title = requiredText(input.title, 'title', TITLE_MAX)
  const goal = requiredText(input.goal, 'goal', GOAL_MAX)
  const context = optionalText(input.context, 'context', CONTEXT_MAX)
  const why = optionalText(input.originWhy, 'origin_why', WHY_MAX)
  const plainSummary = optionalText(input.plainSummary, 'plain_summary', PLAIN_SUMMARY_MAX)
  if (!(LOOP_ORIGIN_KINDS as readonly string[]).includes(input.originKind)) throw new LoopError('invalid_input', `Unknown origin_kind "${String(input.originKind)}"`)

  let owner: string
  if (actor.type === 'bot') {
    owner = actor.slug
    if (input.ownerBot != null && input.ownerBot !== '' && checkBotSlug(input.ownerBot, 'owner_bot') !== owner) {
      throw new LoopError('not_allowed', 'A bot starts loops it owns; hand one off after it exists')
    }
  } else {
    owner = checkBotSlug(input.ownerBot, 'owner_bot')
  }

  const requestedBy = input.requestedByUserId !== undefined
    ? input.requestedByUserId
    : actor.type === 'person' ? actor.userId : null
  const excerpt = input.originExcerpt ? String(input.originExcerpt).trim().slice(0, LOOP_ORIGIN_EXCERPT_MAX_CHARS) || null : null
  const originRef = input.originRef ? String(input.originRef).slice(0, ORIGIN_REF_MAX) : null

  return db.transaction((): CreateLoopResult => {
    const at = nowIso()
    const r = db.prepare(
      `INSERT INTO loops (workspace, title, goal, context, state, owner_bot, requested_by_user_id, origin_kind, origin_ref, origin_excerpt, origin_why, plain_summary,
                          last_activity_at, last_bot_activity_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspace, title, goal, context, owner, requestedBy ?? null, input.originKind, originRef, excerpt, why, plainSummary,
      at, actor.type === 'bot' ? at : null, at, at)
    const id = Number(r.lastInsertRowid)
    appendLoopEvent(db, { loopId: id, actor, kind: 'created', body: goal, at, meta: { ...(input.eventMeta ?? {}), title, owner_bot: owner, origin_kind: input.originKind, origin_ref: originRef } })
    const cards = input.cardIds != null ? linkCards(db, id, input.cardIds, { actor, includeChildren: input.includeChildren }) : null
    return { loop: requireLoop(db, id), cards }
  })()
}
