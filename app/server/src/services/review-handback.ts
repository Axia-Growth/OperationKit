/**
 * Review rounds used up, or a review that could not verify the work, goes back
 * to the card's OWNER BOT, never straight to the person (obj 902837).
 *
 * Operator was asked #432 (a stale fail), #433 / #449 (review blocked / out of
 * rounds) and #364 (merge without a verified review). None of those is a
 * product or business call: the owner bot can re-run the worker with the
 * findings, give its own independent review, or ask for a fresh one. So:
 *
 *   - the AI-review cap-out (`escalateCapOut`) wakes the owner bot here;
 *   - a raise that only says "review rounds used / could not verify"
 *     (`isReviewExhaustedAsk`) from anyone but the owner bot is handed to it
 *     (`planRaise` → `to_owner_bot`) and no decision reaches the person;
 *   - the owner bot raising it itself reaches the person only when it names a
 *     money, legal or direction call.
 *
 * The wake is one row in the existing card-wake outbox (`bot_card_wakes`,
 * need `review_handback`), so its routing, rate limits and switches apply.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { enqueueCardWake, resolveCardWakeRoute, type CardWakeCard, type RouteOptions } from './agent-chat/card-wake-routing.js'

export const REVIEW_HANDBACK_NEED = 'review_handback'

/** What the owner bot is told to do. One source for the wake and the raise text. */
export const REVIEW_HANDBACK_STEPS =
  'You own this card: do not ask the person about review rounds. Do one of: read the pull request yourself and give your own independent review; send the reviewer findings to the worker (my_card_message) so it fixes them; or request a fresh AI review if one is still allowed. Raise a decision only for a real product or business call (money, legal, direction).'

export type ReviewHandback =
  | { woken: true; slug: string; wakeId: number | null }
  | { woken: false; reason: string }

/**
 * Wake the card's owner bot about a used-up or unverifiable review. Never
 * throws. `key` makes the event id (one wake per card per occasion).
 */
export function handBackReviewToOwnerBot(
  objectiveId: number,
  why: string,
  opts: RouteOptions & { db?: Database.Database; key?: string; now?: Date } = {},
): ReviewHandback {
  try {
    const db = opts.db ?? getDb()
    const card = db
      .prepare('SELECT id, owner_bot, agent_context, workspace, assigned_user_id, created_by, deleted_at, ai_review_iteration FROM objectives WHERE id = ?')
      .get(objectiveId) as (CardWakeCard & { deleted_at?: string | null; ai_review_iteration?: number | null }) | undefined
    if (!card || card.deleted_at) return { woken: false, reason: 'the card does not exist' }
    const route = resolveCardWakeRoute(card, db, opts)
    if (!route.ok) return { woken: false, reason: `the owner bot cannot be woken (${route.reason})` }
    const key = opts.key ?? `${Number(card.ai_review_iteration) || 0}`
    const r = enqueueCardWake(db, {
      event_id: `cc_wake_review_handback_${objectiveId}_${key}`,
      slug: route.slug,
      objective_id: objectiveId,
      workspace: route.workspace,
      user_id: route.userId,
      source_event_id: null,
      need_kind: REVIEW_HANDBACK_NEED,
      need_why: `${why.trim().replace(/\s+/g, ' ').slice(0, 400)}. ${REVIEW_HANDBACK_STEPS}`,
    }, opts.now ?? new Date())
    return { woken: true, slug: route.slug, wakeId: r?.id ?? null }
  } catch (err) {
    return { woken: false, reason: err instanceof Error ? err.message : String(err) }
  }
}
