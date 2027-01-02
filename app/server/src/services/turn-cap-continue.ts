/**
 * Turn cap continue (obj 905406): what happens when a worker run hits the
 * per-run turn cap (`--max-turns`, SPAWN_MAX_TURNS).
 *
 * A worker that is still making progress has not failed, so the card thread
 * must not say it did. The rule, in one place and pure so it is unit-testable:
 *
 *  - Progress since the last continuation point (files changed, tests run, new
 *    results written: `measureSegmentProgress` in stall-watchdog.ts) → continue
 *    the SAME session silently. The thread shows a small grey "Continued"
 *    divider, never a red error box and never AUTO-CONTINUE text.
 *  - No progress → still continue, but count it. After
 *    TURN_CAP_STALL_CONTINUES continuations in a row with no progress, stop:
 *    that is a real stall.
 *  - The card cost cap is reached → stop. The cap itself is not changed here;
 *    this only reads the verdict of the existing guard (`evaluateCeiling`).
 *  - A stop writes ONE plain line to the thread: why it stopped, what is next.
 *
 * There is no fixed number of continuations any more. MAX_TURNS_AUTO_CONTINUE
 * stays as the off switch only (0 = never continue).
 */

/** Continuations in a row with no progress before the run counts as stalled. */
export const TURN_CAP_STALL_CONTINUES = 2

/** Text of the grey divider the thread shows at a silent continuation. */
export const TURN_CAP_CONTINUED_LABEL = 'Continued'

/** What the WORKER reads when it is continued. Never shown in the card thread. */
export const TURN_CAP_RESUME_TEXT =
  'Continue exactly where you left off and carry on to completion. Your last run reached its ' +
  'per-run turn limit while you were making progress. That limit is a safety cap, not a problem ' +
  'with your work or your account. This is the SAME session and no work was lost.'

export type TurnCapStopReason = 'stall' | 'cost_cap' | 'disabled'

export interface TurnCapInput {
  /** MAX_TURNS_AUTO_CONTINUE > 0. */
  enabled: boolean
  /** Real progress was made since the last continuation point. */
  progressed: boolean
  /** Continuations already granted in a row with no progress. */
  noProgressContinues: number
  /** Set when the card cost cap is reached (the guard's own sentence). */
  costCapReason?: string | null
}

export type TurnCapDecision =
  | { action: 'continue'; noProgressContinues: number }
  | { action: 'stop'; reason: TurnCapStopReason; message: string | null }

export function turnCapStopMessage(reason: TurnCapStopReason, costCapReason?: string | null): string | null {
  if (reason === 'stall') {
    return (
      `Stopped: this run reached its turn limit again after ${TURN_CAP_STALL_CONTINUES} continuations in a row with no new progress ` +
      '(no files changed, no tests run, no results written). The card moves to review. Send a message on the card to continue it.'
    )
  }
  if (reason === 'cost_cap') {
    const why = costCapReason ? ` ${costCapReason}` : ''
    return `Stopped: this card reached its cost cap, so it was not continued after the turn limit.${why} The card moves to review. Raise the cap or send a message to continue it.`
  }
  return null // disabled: the old routing to review, unchanged
}

export function decideTurnCapContinue(i: TurnCapInput): TurnCapDecision {
  if (!i.enabled) return { action: 'stop', reason: 'disabled', message: null }
  if (i.costCapReason) return { action: 'stop', reason: 'cost_cap', message: turnCapStopMessage('cost_cap', i.costCapReason) }
  if (i.progressed) return { action: 'continue', noProgressContinues: 0 }
  const used = i.noProgressContinues >= 0 ? i.noProgressContinues : 0
  if (used >= TURN_CAP_STALL_CONTINUES) return { action: 'stop', reason: 'stall', message: turnCapStopMessage('stall') }
  return { action: 'continue', noProgressContinues: used + 1 }
}

/** The result line the CLI writes when the turn cap fires (parser side, text or subtype). */
export function isTurnCapResult(event: { subtype?: unknown; result?: unknown; error?: unknown }): boolean {
  if (event.subtype === 'error_max_turns') return true
  const text = typeof event.result === 'string' ? event.result : typeof event.error === 'string' ? event.error : ''
  return /maximum number of turns/i.test(text)
}
