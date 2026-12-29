/**
 * Where a card sits on the Board (columns and Calm lanes). PURE rules, shared
 * by the Board in the browser and by the server's one Needs-you count
 * (obj 904931, server/src/services/needs-you-count.ts), so "cards to sign off"
 * can never be worked out two different ways.
 */
import { isInFlightStatus } from './workflow.js'
import { isSystemWait, type RuntimeWait } from './runtime-wait.js'
import { DEFAULT_AGENT_CONTEXT, isUnverifiableReviewHandoff, type CardOwner } from './ownership.js'
import { reviewHandledByBots } from './bot-work.js'
import { runStopOf, type RunStop } from './run-stop.js'
import type { ObjectiveStatus } from './types-core.js'

type ColumnObj = {
  status: ObjectiveStatus
  delegate_mode?: boolean | number | null
  session_id?: string | null
  ai_review_verdict?: string | null
  blocked_reason?: string | null
}
type ColumnChild = { status: ObjectiveStatus }

/**
 * A `review` card that still has an agent session on it is not waiting on the
 * human — an agent is running a turn (a follow-up, or the worker finishing the
 * turn in which it routed itself to review). The poller's review sweep nulls
 * `session_id` the moment that process exits, so `session_id` on a review
 * card means "an agent is on it" (obj 900669).
 */
export function hasLiveSession(obj: { session_id?: string | null }): boolean {
  return obj.session_id != null && obj.session_id !== ''
}

/**
 * Where a card sits on the board.
 *
 * A delegator with in-flight workers is shown in Working between wakes.
 * That remap must NOT apply when the card itself is in `review`: fireWake
 * treats review as human-owned and will not auto-wake, so hiding it in
 * Working strands Needs You work (obj 704132 — parent Needs You, child
 * failed review, card stuck in Working).
 */
export function boardColumnOf(
  obj: ColumnObj,
  children?: readonly ColumnChild[] | undefined,
): ObjectiveStatus {
  // obj 900669 — Needs You is only cards that genuinely need the human. A
  // review card with an agent still running on it sits in Working until that
  // session ends; then it drops back into Needs You.
  // obj 902430 — the AI reviewer could not run its checks twice and the card
  // went back to its owner bot for an independent review: the bot's turn, so
  // it sits in Working, never in Needs You.
  if (obj.status === 'review') return hasLiveSession(obj) || isUnverifiableReviewHandoff(obj) ? 'working' : 'review'
  const inFlight = children?.some(w => isInFlightStatus(w.status)) ?? false
  return obj.delegate_mode && inFlight ? 'working' : obj.status
}

/**
 * The cards that genuinely need the human: the top-level cards whose board
 * column is Needs You. This is the ONE definition — the header's "need you"
 * count and the Needs You column both render from it, so they cannot disagree
 * (obj 900669: the header said 2 while the column held many more).
 */
export function needsYouCards<T extends ColumnObj & { id: number }>(
  topLevel: readonly T[],
  childrenByParent?: ReadonlyMap<number, readonly ColumnChild[]>,
): T[] {
  return topLevel.filter(o => boardColumnOf(o, childrenByParent?.get(o.id)) === 'review')
}

/* ─────────────────────────────────────────────────────────
   Calm board lanes (obj 902312, Figma 36:2923). The board shows FIVE lanes,
   in this order: Planning · Working · Needs you · Ready for review · Done.
   A lane is a view over the card's status; nothing on the server changes.

     planning  status planning or queue (not started yet)
     working   a bot is on it: working, AI review running, a review card with
               a live session, a delegator with workers in flight
               Also a card that is only WAITING ON THE SYSTEM (obj 902850:
               waiting for a seat, retrying, blocked on disk space), whatever
               its stored status. Its chip says which, in plain words.
     needs     ORANGE — a review card a person must unblock or decide: the AI
               review failed or was blocked, a blocker, a missing secret, or a
               job that ended by asking (job_disposition needs_review)
     ready     VIOLET — a review card whose work is finished and waits for the
               person to look and accept it (AI review passed, no AI review,
               or still waiting for one)
     done      done (cancelled cards live in the archive, as before)

   Both `needs` and `ready` are review-status cards with nobody on them, so
   together they are exactly what the old Needs You column held (the bulk
   triage bar acts on both).
   ───────────────────────────────────────────────────────── */
export const BOARD_LANES = ['planning', 'working', 'needs', 'ready', 'done'] as const
export type BoardLane = (typeof BOARD_LANES)[number]

/**
 * Phone tab order. The phone frame (Figma 38:395) keeps the desktop order,
 * Plan · Working · Needs you · Review · Done (obj 902317), so a lane is in the
 * same place on every screen. The lane that OPENS first is still the one that
 * waits on the person (PreviewBoard's shownMobileLane).
 */
export const BOARD_LANES_MOBILE: readonly BoardLane[] = BOARD_LANES

export const LANE_META: Record<BoardLane, { label: string; short: string; tone: 'neutral' | 'working' | 'needs' | 'review' | 'ok' }> = {
  planning: { label: 'Planning', short: 'Plan', tone: 'neutral' },
  working: { label: 'Working', short: 'Working', tone: 'working' },
  needs: { label: 'Needs you', short: 'Needs you', tone: 'needs' },
  ready: { label: 'Ready for review', short: 'Review', tone: 'review' },
  done: { label: 'Done', short: 'Done', tone: 'ok' },
}

type LaneObj = ColumnObj & {
  ai_review_verdict?: string | null
  has_open_decision?: boolean | number | null
  has_blockers?: boolean | number | null
  needs_secret?: unknown
  job_disposition?: string | null
  owner_bot?: string | null
  bot_owner?: string | null
  agent_context?: string | null
  current_owner?: Pick<CardOwner, 'bot' | 'handed_off_from_bot'> | null
  /** obj 902850: waiting on the system (seat busy, retry, disk). Server-derived. */
  runtime_wait?: RuntimeWait | null
  /** obj 904958: the runner stopped the card (server-derived); the raw fields below let an older payload be read the same way. */
  run_stop?: RunStop | null
  ai_review_findings?: string | null
  stop_detail?: string | null
}

/**
 * obj 904958: the runner stop on a card, or null. The server sends `run_stop`;
 * a payload without it is read through the same shared rule.
 */
export function cardRunStop(obj: LaneObj): RunStop | null {
  return obj.run_stop !== undefined ? obj.run_stop : runStopOf(obj)
}

/** obj 904958: stopped at its time or cost limit. Not reviewed, bots pick it up, never an ask to the person. */
export function isLimitStopped(obj: LaneObj): boolean {
  const s = cardRunStop(obj)
  return s != null && s.kind !== 'other'
}

/**
 * obj 902850 (L-27 B3): is the card only waiting on the system? Every seat of
 * its engine is busy, a retry is counting down, or the server is out of disk
 * space. Such a card is work in progress whatever its stored status, so it
 * must never read as "Ready for review".
 */
export function isWaitingOnSystem(obj: Pick<LaneObj, 'runtime_wait'>): boolean {
  return isSystemWait(obj.runtime_wait)
}

function hasNeedsSecret(v: unknown): boolean {
  if (v == null || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v)
      return Array.isArray(parsed) ? parsed.length > 0 : !!parsed
    } catch {
      return true
    }
  }
  return typeof v === 'object'
}

function isBotOwnedCard(obj: LaneObj): boolean {
  return Boolean(
    obj.bot_owner
    || obj.owner_bot
    || obj.current_owner?.bot
    || obj.current_owner?.handed_off_from_bot
    || (obj.agent_context && obj.agent_context !== DEFAULT_AGENT_CONTEXT),
  )
}

/**
 * L-27 A5: true when Feed / shared/bot-work.ts classifies this review failure
 * as a bot-handled `review_retry` (bot-owned card with `ai_review_verdict='fail'`).
 * Such cards belong to the bot to retry, not in the human orange `Needs you` lane.
 */
export function isBotHandledReviewRetry(obj: LaneObj): boolean {
  return reviewHandledByBots({
    status: obj.status,
    session_id: obj.session_id,
    ai_review_verdict: obj.ai_review_verdict,
    blocked_reason: obj.blocked_reason,
    ai_review_findings: obj.ai_review_findings,
    stop_detail: obj.stop_detail,
    bot_owned: isBotOwnedCard(obj),
  }) === 'review_retry'
}

/** Does a review card with nobody on it need the person to decide or unblock it (orange)? */
export function reviewNeedsPerson(obj: LaneObj): boolean {
  if (obj.has_open_decision === true || Number(obj.has_open_decision) > 0) return true
  // obj 904958: the runner sets has_blockers when it stops a card at a limit, and an
  // old row holds `blocked`. Neither is an ask: the stop is the bots' to pick up.
  // A secret or a job that asked on the same card still is; a real `fail` still is.
  const limitStop = isLimitStopped(obj)
  if (!limitStop && (obj.has_blockers === true || Number(obj.has_blockers) > 0)) return true
  if (hasNeedsSecret(obj.needs_secret)) return true
  if (obj.job_disposition === 'needs_review') return true
  if (!limitStop && obj.ai_review_verdict === 'blocked') return true
  if (obj.ai_review_verdict === 'fail') return !isBotHandledReviewRetry(obj)
  return false
}

/** The Calm lane a card sits in (built on {@link boardColumnOf}, so the live-session rules hold). */
export function boardLaneOf(obj: LaneObj, children?: readonly ColumnChild[] | undefined): BoardLane | null {
  const col = boardColumnOf(obj, children)
  switch (col) {
    case 'planning':
    case 'queue':
      return 'planning'
    case 'working':
    case 'ai_review':
      return 'working'
    case 'review':
      // A real ask of a person always wins. After that, a card that is only
      // waiting on the system is still Working, never Ready for review.
      if (reviewNeedsPerson(obj)) return 'needs'
      if (isWaitingOnSystem(obj)) return 'working'
      if (isBotHandledReviewRetry(obj)) return 'working'
      // obj 904958: stopped at a limit and not reviewed is not "Ready for review".
      if (isLimitStopped(obj)) return 'working'
      return 'ready'
    case 'done':
      return 'done'
    default:
      return null
  }
}

export function orderBoardLanes(mobile: boolean): readonly BoardLane[] {
  return mobile ? BOARD_LANES_MOBILE : BOARD_LANES
}
