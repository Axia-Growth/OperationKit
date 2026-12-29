import { useSyncExternalStore } from 'react'
import { toast } from '../components/ui/Toaster'
import { actionErrorMessage } from './format'
import { formatCardNumber } from '../../../shared/card-number'
import type { StatusAction } from './statusActions'

/**
 * Undo for "Mark done" and "Send back" (obj 904934, Operator's design review).
 *
 * Both moves start things on the server that cannot be taken back: Mark done
 * stops the card's worker, runs the completion gates and reaps its worktree;
 * Send back starts a fresh worker. So the undo is NOT a second request that
 * tries to reverse the first. The press only starts a short countdown with an
 * "Undo" toast, and the status request is sent when the countdown ends.
 * Undo inside the window means nothing was ever sent: the card is exactly as it
 * was, and no worker was started or stopped.
 *
 * One rule for every place the two moves can be pressed: the board card's "…"
 * menu, the card drawer and the card page header all call
 * {@link requestStatusMove}. Every other move (Start, Reopen, Skip planning …)
 * goes straight through.
 */

/** How long Undo is offered before the move is sent. */
export const STATUS_UNDO_MS = 5000

/** The moves that wait for the Undo window, by the label the person pressed. */
const UNDOABLE: Record<string, { pending: string; undone: string }> = {
  'Mark done': { pending: 'will be marked done', undone: 'not marked done' },
  'Send back': { pending: 'will be sent back', undone: 'not sent back' },
}

export function isUndoableMove(action: Pick<StatusAction, 'label'>): boolean {
  return action.label in UNDOABLE
}

interface PendingMove {
  action: StatusAction
  timer: ReturnType<typeof setTimeout>
  toastId: string
  commit: () => void | Promise<unknown>
}

const pending = new Map<number, PendingMove>()
const listeners = new Set<() => void>()
const emit = () => { for (const l of listeners) l() }
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

async function run(id: number, commit: () => void | Promise<unknown>): Promise<void> {
  try {
    await commit()
  } catch (err) {
    toast.error(`${formatCardNumber(id)} was not changed`, { description: actionErrorMessage(err, 'Could not change the card. Try again.') })
  }
}

function settle(id: number): PendingMove | undefined {
  const p = pending.get(id)
  if (!p) return undefined
  clearTimeout(p.timer)
  pending.delete(id)
  toast.dismiss(p.toastId)
  emit()
  return p
}

/** Take the move back. True when one was waiting (nothing was sent). */
export function undoStatusMove(id: number): boolean {
  const p = settle(id)
  if (!p) return false
  toast.info(`Undone: ${formatCardNumber(id)} ${UNDOABLE[p.action.label]?.undone ?? 'not changed'}`, { duration: 3000 })
  return true
}

/** Send every waiting move now (the page is going away). */
export function flushStatusMoves(): void {
  for (const id of Array.from(pending.keys())) {
    const p = settle(id)
    if (p) void run(id, p.commit)
  }
}

/**
 * A person pressed a status move. Mark done and Send back wait
 * {@link STATUS_UNDO_MS} behind an Undo toast and resolve at once; every other
 * move runs now, and its error reaches the caller as before.
 * A second press on a card whose move is still waiting is ignored.
 */
export function requestStatusMove(opts: {
  id: number
  action: StatusAction
  commit: () => void | Promise<unknown>
}): Promise<'deferred' | 'committed' | 'ignored'> {
  const { id, action, commit } = opts
  if (pending.has(id)) return Promise.resolve('ignored')
  if (!isUndoableMove(action)) return Promise.resolve(commit()).then(() => 'committed' as const)

  const toastId = toast.info(`${formatCardNumber(id)} ${UNDOABLE[action.label].pending}`, {
    description: `In ${Math.round(STATUS_UNDO_MS / 1000)} seconds. Undo leaves the card as it is.`,
    // The countdown below is the clock; the toast is closed with it.
    duration: Infinity,
    action: { label: 'Undo', onAction: () => { undoStatusMove(id) } },
  })
  const timer = setTimeout(() => {
    const p = settle(id)
    if (p) void run(id, p.commit)
  }, STATUS_UNDO_MS)
  pending.set(id, { action, timer, toastId, commit })
  emit()
  return Promise.resolve('deferred')
}

/** The move waiting on this card, if any (for "Marking done…" states and disabled buttons). */
export function pendingStatusMove(id: number): StatusAction | null {
  return pending.get(id)?.action ?? null
}

export function usePendingStatusMove(id: number): StatusAction | null {
  return useSyncExternalStore(subscribe, () => pendingStatusMove(id), () => null)
}

// A move the person did not undo still happens if they leave inside the window.
if (typeof window !== 'undefined') window.addEventListener('pagehide', flushStatusMoves)
