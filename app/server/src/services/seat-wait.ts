/**
 * Waiting for a seat without pretending to be finished (obj 902850, L-27 B3).
 *
 * When every account ("seat") of a card's engine is busy, a follow-up cannot
 * start a session. The card used to be flipped `working → review` so the queue
 * drain's later `PATCH … {status:'working'}` would be a real start instead of a
 * `working → working` no-op (`recoverSeatBusyFollowUp`, obj 902752). That made
 * waiting work look finished and put it in the review pile.
 *
 * Now the card STAYS `working`. It is in the account router's seat queue, which
 * is what `runtime_wait` reads ("Waiting for seat"), and three things keep it
 * from being stranded:
 *   1. the poller does not route a seat-queued card's dead session to review
 *      (`isQueuedForSeat`, poller-loop.ts) and the orphan sweep skips it;
 *   2. the drain releases it only when its own engine has a free seat
 *      (`planQueueDrain`), so it is not popped and re-queued every 30 seconds;
 *   3. when the drain does release it, `resumeSeatWaitingCard` (below) resumes
 *      the SAME session with the parked messages, instead of the status PATCH
 *      that would do nothing for a `working` card.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { SeatKind } from './seat-pool.js'

/** What a resumed session is told when no message was waiting for it. */
export const SEAT_FREE_RESUME_MESSAGE =
  'AUTO-RESUME: this card was waiting for a free account, and one is free now. Continue the work exactly ' +
  'where you left off: pick up from your last action and carry on to completion. No work was lost.'

export type SeatWaitResume =
  /** The card is not a `working` card waiting for a seat: the caller starts it the usual way. */
  | 'not_applicable'
  /** The same session was resumed (with the parked messages, when there were any). */
  | 'resumed'
  /** Still no free seat: the card is back in the seat queue and still reads "Waiting for seat". */
  | 'waiting'
  /** A session of the card is already running: nothing to do. */
  | 'running'
  /** The resume failed for another reason: the poller's normal dead-session routing takes over. */
  | 'failed'

export interface SeatWaitDeps {
  db: Database.Database
  /** Are messages parked in `followup_queue` for this card? */
  hasPendingFollowUps: (objectiveId: number) => boolean
  /** Deliver every parked message to the card's session. True when a session took them. */
  deliverQueued: (objective: Objective) => boolean
  /** Resume the session with a plain "carry on" note. Throws when it cannot. */
  resume: (objective: Objective, message: string) => void
  /** `working` = alive and mid-turn. */
  sessionState: (sessionId: string) => 'working' | 'review' | 'dead'
  isQueuedForSeat: (objectiveId: number) => boolean
  broadcast: (objective: Objective) => void
  log?: (line: string) => void
}

function read(db: Database.Database, id: number): Objective | undefined {
  return db.prepare('SELECT * FROM objectives WHERE id = ? AND deleted_at IS NULL').get(id) as Objective | undefined
}

/**
 * The queue drain released this card. If it is a `working` card that was
 * waiting for a seat, resume its own session here (the status PATCH the drain
 * sends is a no-op for a `working` card). Never throws.
 */
export function resumeSeatWaitingCard(objectiveId: number, deps: SeatWaitDeps): SeatWaitResume {
  const log = deps.log ?? (() => {})
  let row: Objective | undefined
  try { row = read(deps.db, objectiveId) } catch { return 'not_applicable' }
  if (!row || row.status !== 'working') return 'not_applicable'
  if (!row.session_id) {
    // Nothing to resume. Start it fresh the way the drain always has: a card in
    // `review` is a real start for the status PATCH, a `working` one is not.
    deps.db.prepare("UPDATE objectives SET status = 'review', updated_at = datetime('now') WHERE id = ? AND status = 'working'").run(objectiveId)
    return 'not_applicable'
  }
  try {
    if (deps.hasPendingFollowUps(objectiveId)) {
      if (deps.deliverQueued(row)) {
        log(`[seat-wait] objective ${objectiveId}: a seat is free, parked messages delivered to ${row.session_id}`)
        return 'resumed'
      }
    } else {
      if (deps.sessionState(row.session_id) === 'working') return 'running'
      deps.resume(row, SEAT_FREE_RESUME_MESSAGE)
      const updated = read(deps.db, objectiveId)
      if (updated) deps.broadcast(updated)
      log(`[seat-wait] objective ${objectiveId}: a seat is free, session ${row.session_id} resumed`)
      return 'resumed'
    }
  } catch (err) {
    if (!deps.isQueuedForSeat(objectiveId)) {
      log(`[seat-wait] objective ${objectiveId}: resume failed: ${err instanceof Error ? err.message : String(err)}`)
      return 'failed'
    }
  }
  if (deps.isQueuedForSeat(objectiveId)) {
    // The seat went to someone else between the drain's count and this start.
    const still = read(deps.db, objectiveId)
    if (still) deps.broadcast(still)
    return 'waiting'
  }
  return 'failed'
}

/**
 * Which engines could this queued card start on (for `planQueueDrain`)? A
 * `working` card resumes its own session, so only its own engine counts; any
 * other card may also use a failover engine when its policy allows one.
 * `null` = the card is gone.
 */
export function drainEnginesForCard(
  card: { status: string; model: string | null } | undefined,
  engineOf: (model: string | null) => SeatKind,
  failoverOrder: () => readonly SeatKind[],
): SeatKind[] | null {
  if (!card) return null
  const own = engineOf(card.model)
  // A Gemini 4 Neon card never leaves its engine (obj 901948).
  if (card.status === 'working' || own === 'antigravity') return [own]
  return [own, ...failoverOrder().filter(k => k !== own)]
}
