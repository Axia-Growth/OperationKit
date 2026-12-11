/**
 * Truthful runtime states (obj 902850, L-27 B3).
 *
 * A card that is only waiting on the SYSTEM (every account of its engine is
 * busy, a retry is counting down, the server is out of disk) used to be parked
 * in `review`, so waiting work looked finished and the review pile grew. The
 * wait is now a piece of metadata the server derives at read time
 * (`runtime_wait` on a card, `services/runtime-wait.ts`). It is NOT a status:
 * `working`, `review` and `done` mean what they always meant, and there is no
 * new column.
 *
 * One rule for where a waiting card sits and what it says, used by the Board,
 * the card drawer and the loop page.
 */

export const RUNTIME_WAIT_STATES = ['waiting_for_seat', 'retrying', 'queued', 'blocked'] as const
export type RuntimeWaitState = (typeof RUNTIME_WAIT_STATES)[number]

export interface RuntimeWait {
  state: RuntimeWaitState
  /** One plain sentence: why it waits and what happens next. */
  reason: string
  /** ISO time the wait began, when the server knows it. */
  since?: string | null
}

/** The words on the chip. */
export const RUNTIME_WAIT_LABEL: Record<RuntimeWaitState, string> = {
  waiting_for_seat: 'Waiting for seat',
  retrying: 'Retrying',
  queued: 'Queued',
  blocked: 'Blocked',
}

export function isRuntimeWait(v: unknown): v is RuntimeWait {
  return !!v && typeof v === 'object'
    && (RUNTIME_WAIT_STATES as readonly string[]).includes((v as { state?: unknown }).state as string)
    && typeof (v as { reason?: unknown }).reason === 'string'
}

/**
 * Is the card waiting on the system right now, so it must never read as
 * "Ready for review"? `queued` is a card that has not started: it already sits
 * in Planning and is not a system wait in this sense.
 */
export function isSystemWait(w: RuntimeWait | null | undefined): w is RuntimeWait {
  return !!w && w.state !== 'queued'
}

export function runtimeWaitLabel(w: RuntimeWait | null | undefined): string | null {
  return w ? RUNTIME_WAIT_LABEL[w.state] ?? null : null
}
