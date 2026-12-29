import type { Objective, ObjectiveStatus } from '@operationkit/shared'
import { hasLiveSession, type BoardLane } from './boardColumns'

/**
 * The ONE status-action map (polish F4, #900805). The board card, the card
 * viewer header, the archive row and the edit modal all read their move
 * labels from here, so a card never says "Approve" while the open viewer of
 * the same card says "Done", or "Re-open" next to "Re-Open".
 *
 * Labels are sentence case. `variant` is the emphasis when the surface has
 * room for one primary action (the viewer). The board card shows only its
 * lane's subset of these moves, see {@link boardCardActionsFor}.
 */
export interface StatusAction {
  label: string
  target: ObjectiveStatus
  variant: 'primary' | 'secondary'
}

export const REOPEN_LABEL = 'Reopen'

export const STATUS_ACTIONS: Record<ObjectiveStatus, StatusAction[]> = {
  planning: [{ label: 'Skip planning', target: 'queue', variant: 'secondary' }],
  queue: [{ label: 'Start', target: 'working', variant: 'primary' }],
  // obj 902312 (Calm drawer, Figma 36:3175): "Mark done" / "Send back".
  working: [{ label: 'Mark done', target: 'done', variant: 'secondary' }],
  ai_review: [{ label: 'Force done', target: 'done', variant: 'secondary' }],
  review: [
    { label: 'Mark done', target: 'done', variant: 'primary' },
    { label: 'Send back', target: 'working', variant: 'secondary' },
  ],
  done: [{ label: REOPEN_LABEL, target: 'working', variant: 'secondary' }],
  // obj 700595: a retired card goes back to the queue, not straight to work.
  cancelled: [{ label: REOPEN_LABEL, target: 'queue', variant: 'secondary' }],
}

export function statusActionsFor(status: ObjectiveStatus): StatusAction[] {
  return STATUS_ACTIONS[status] ?? []
}

/**
 * The status whose moves a card offers. obj 900669: a review card with an
 * agent still running on it sits in Working, so it offers Working's move
 * (Done), not Approve. The board card and the viewer both go through this,
 * so they never disagree about the same card.
 */
export function actionStatusOf(o: Pick<Objective, 'status' | 'session_id'>): ObjectiveStatus {
  return o.status === 'review' && hasLiveSession(o) ? 'working' : o.status
}

/** The two moves for a card waiting on a person (obj 902553), in this order. */
export const SEND_BACK_ACTION: StatusAction = { label: 'Send back', target: 'working', variant: 'secondary' }
export const MARK_DONE_ACTION: StatusAction = { label: 'Mark done', target: 'done', variant: 'primary' }

/**
 * The moves on a BOARD CARD's face, by the lane it sits in (obj 902553, then
 * obj 904934, Operator's design review Dec 22):
 *   Done                         → Reopen
 *   Needs you / Ready for review → none on the face: Send back and Mark done
 *                                  are in the card's "…" menu
 *                                  ({@link boardCardMenuActionsFor})
 *   Planning / Working           → none (a bot is on it, or it has not started)
 * Every other move (Start, Skip planning, Force done …) stays in the card
 * detail, which still reads {@link STATUS_ACTIONS}. A card outside the five
 * lanes (a retired card) offers Reopen, as the archive does.
 */
export function boardCardActionsFor(lane: BoardLane | null | undefined, status: ObjectiveStatus): StatusAction[] {
  if (lane === 'needs' || lane === 'ready') return []
  if (lane === 'done' || status === 'done' || status === 'cancelled') return STATUS_ACTIONS[status === 'cancelled' ? 'cancelled' : 'done']
  return []
}

/**
 * The moves in a board card's "…" menu (obj 904934): a card waiting on a
 * person offers Send back and Mark done there, never on the face, so a stray
 * click on a card cannot move it. Both wait behind Undo (lib/undoableStatus).
 */
export function boardCardMenuActionsFor(lane: BoardLane | null | undefined): StatusAction[] {
  return lane === 'needs' || lane === 'ready' ? [SEND_BACK_ACTION, MARK_DONE_ACTION] : []
}
