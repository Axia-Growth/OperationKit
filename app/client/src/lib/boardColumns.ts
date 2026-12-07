import { isInFlightStatus, isUnverifiableReviewHandoff, type ObjectiveStatus } from '@operationkit/shared'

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
  has_blockers?: boolean | number | null
  needs_secret?: unknown
  job_disposition?: string | null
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

/** Does a review card with nobody on it need the person to decide or unblock it (orange)? */
export function reviewNeedsPerson(obj: LaneObj): boolean {
  return obj.ai_review_verdict === 'fail'
    || obj.ai_review_verdict === 'blocked'
    || obj.has_blockers === true || Number(obj.has_blockers) > 0
    || hasNeedsSecret(obj.needs_secret)
    || obj.job_disposition === 'needs_review'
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
      return reviewNeedsPerson(obj) ? 'needs' : 'ready'
    case 'done':
      return 'done'
    default:
      return null
  }
}

export function orderBoardLanes(mobile: boolean): readonly BoardLane[] {
  return mobile ? BOARD_LANES_MOBILE : BOARD_LANES
}
