/**
 * Truthful runtime states (obj 902850, L-27 B3): is this card waiting on the
 * SYSTEM right now, and why?
 *
 * Derived at read time from facts the server already keeps. Nothing is stored
 * on the card and there is no new status:
 *   - the account router's seat queue  → Waiting for seat
 *   - a scheduled overload retry       → Retrying
 *   - the host-disk waiting list       → Blocked (out of disk space)
 *   - status `queue`                   → Queued (not started yet)
 *
 * The modules that own those facts register a reader here
 * (`registerRuntimeWaitSource`), so this file imports none of them and a
 * process that never loaded one (a unit test, a script) simply reports "not
 * waiting". `mapObjective` and the WebSocket `objective_updated` broadcast both
 * attach the result as `runtime_wait`, so the Board, the card drawer and the
 * loop page read ONE answer.
 */
import type { RuntimeWait } from '@operationkit/shared'
import { getModelEngine } from './model-registry.js'
import { SEAT_KIND_NAME } from './seat-pool.js'

export interface RuntimeWaitSources {
  /** ISO time the card joined the seat queue, or null when it is not in it. */
  seatQueuedSince?: (objectiveId: number) => string | null
  /** A retry of this session is scheduled: which attempt, out of how many. */
  overloadRetry?: (sessionId: string) => { attempt: number; max: number } | null
  /** The card is on the "restart when disk space is back" list. */
  diskWaiting?: (objectiveId: number) => boolean
}

const registered: RuntimeWaitSources = {}

export function registerRuntimeWaitSource(source: RuntimeWaitSources): void {
  Object.assign(registered, source)
}

export interface RuntimeWaitRow {
  id: number
  status: string
  session_id?: string | null
  model?: string | null
  auto_start_note?: string | null
}

function engineName(model: string | null | undefined): string {
  try {
    return SEAT_KIND_NAME[getModelEngine(model)] ?? 'AI'
  } catch {
    return 'AI'
  }
}

/** Pure given `sources`. Never throws: a reader that fails reads as "not waiting". */
export function runtimeWaitFor(row: RuntimeWaitRow, sources: RuntimeWaitSources = registered): RuntimeWait | null {
  if (!row || row.status === 'done' || row.status === 'cancelled') return null
  const safe = <T>(fn: () => T, fallback: T): T => {
    try { return fn() } catch { return fallback }
  }
  if (safe(() => sources.diskWaiting?.(row.id) ?? false, false)) {
    return {
      state: 'blocked',
      reason: 'The server is out of disk space. This card restarts on its own once space is back.',
    }
  }
  const since = safe(() => sources.seatQueuedSince?.(row.id) ?? null, null)
  if (since) {
    return {
      state: 'waiting_for_seat',
      reason: `Every ${engineName(row.model)} account is busy or at its limit. This card starts again on its own when one is free.`,
      since,
    }
  }
  if (row.session_id) {
    const retry = safe(() => sources.overloadRetry?.(row.session_id!) ?? null, null)
    if (retry) {
      return {
        state: 'retrying',
        reason: `The AI service was overloaded. Trying again on its own (attempt ${retry.attempt} of ${retry.max}).`,
      }
    }
  }
  if (row.status === 'queue') {
    const note = typeof row.auto_start_note === 'string' ? row.auto_start_note.trim() : ''
    return { state: 'queued', reason: note || 'Not started yet.' }
  }
  return null
}
