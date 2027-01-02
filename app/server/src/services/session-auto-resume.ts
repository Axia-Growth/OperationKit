/**
 * Auto-resume on limit / overload / max-turns — extracted from session-manager.ts
 * (behavior frozen). Counters live in session-death.ts. sendFollowUp is on the facade.
 */
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { pickSeatOfKind, seatCount, enqueueSession } from './account-router.js'
import { MAX_TURNS_AUTO_CONTINUE } from '../config.js'
import { getModelEngine } from './model-registry.js'
import {
  decideTurnsContinue,
  autoResumeCounts,
  overloadRetryCounts,
  overloadRetryPending,
  turnsContinueCounts,
} from './session-death.js'
import { sendFollowUp } from './session-followup.js'
import { noteStartReason } from './session-start-reasons.js'
import { registerRuntimeWaitSource } from './runtime-wait.js'
import { decideTurnCapContinue, TURN_CAP_RESUME_TEXT, TURN_CAP_STALL_CONTINUES, type TurnCapStopReason } from './turn-cap-continue.js'

// ── Auto-resume on account limit (objective 337) ──
//
// When a session dies because its Claude account hit a usage/spend limit, rotate
// the objective onto a fresh account and respawn it — completely uninterrupted —
// instead of parking it in `review` for a manual resume. The rotation reuses the
// proven sendFollowUp() respawn path: handleSessionDeath() has already deleted the
// session from activeSessions and cooled down the capped account via
// recordRateLimit(), so sendFollowUp falls through to its history-flattening
// respawn and re-picks a fresh seat of the card's engine.
//
// Stops (parks in review) only when EVERY seat of the engine is limited — and even
// then it is enqueued, so the account-router drain timer auto-resumes it the
// moment the earliest cooldown expires (≤5h). Since obj 902840 every engine does
// this inside its own seats (sendFollowUp re-picks a seat of the card's engine);
// an engine with no seats at all is skipped and falls back to normal behavior.
const AUTO_RESUME_MESSAGE =
  'AUTO-RESUME: the account you were running on hit its usage/spend limit, so you have been ' +
  'automatically moved to a fresh account. Continue the work exactly where you left off — pick ' +
  'up from your last action and carry on to completion. No work was lost.'

// Circuit breaker. The PRIMARY terminator is the account cooldown chain
// (pickSeatOfKind() returns null once all seats are limited → enqueue → drain),
// which naturally bounds rotations to the size of the pool. This counter only
// guards against a pathological tight loop (e.g. a non-limit error misclassified
// as a limit that respawns and instantly dies again). Keyed by sessionId, which
// sendFollowUp preserves across respawns, so it counts rotations within one
// logical session; a genuinely new session gets a new id and a fresh count.
const MAX_AUTO_RESUMES = 8

export type AutoResumeOutcome = 'rotated' | 'exhausted' | 'skipped'

/**
 * Attempt to auto-rotate a limit-killed session onto a fresh account.
 * - 'rotated'   → respawned on a fresh account under the same sessionId (caller keeps status 'working')
 * - 'exhausted' → all accounts limited; enqueued for drain auto-resume (caller parks in 'review' + notifies)
 * - 'skipped'   → codex / circuit-breaker tripped (caller falls back to normal review parking)
 */
export function autoResumeOnLimit(sessionId: string, objective: Objective): AutoResumeOutcome {
  // obj 902840: every engine rotates inside its OWN seats (Codex onto another
  // ChatGPT seat, Gemini 4 Neon onto another Google AI seat), never across
  // engines. An engine with no seats at all has nothing to rotate to.
  const engine = getModelEngine(objective.model)
  if (seatCount(engine) === 0) return 'skipped'

  const count = autoResumeCounts.get(sessionId) || 0
  if (count >= MAX_AUTO_RESUMES) {
    console.warn(`[session-manager] Auto-resume circuit breaker (${MAX_AUTO_RESUMES}) hit for ${sessionId} — parking for human review`)
    autoResumeCounts.delete(sessionId)
    return 'skipped'
  }

  // Probe availability. pickSeatOfKind() is a pure selector (no reservation side
  // effect), so calling it here and again inside sendFollowUp is safe.
  if (!pickSeatOfKind(engine)) {
    enqueueSession(objective.id)
    autoResumeCounts.delete(sessionId)
    console.log(`[session-manager] All ${engine} seats limited — objective ${objective.id} queued for drain auto-resume`)
    return 'exhausted'
  }

  autoResumeCounts.set(sessionId, count + 1)
  console.log(`[session-manager] Auto-rotating objective ${objective.id} (session ${sessionId}) to a fresh account after limit (attempt ${count + 1}/${MAX_AUTO_RESUMES})`)
  noteStartReason(objective.id, 'resume_after_limit', 'auto-resume')
  sendFollowUp(sessionId, AUTO_RESUME_MESSAGE, objective)
  return 'rotated'
}

// ── Auto-retry on Anthropic overload (HTTP 529) ──
//
// A 529 "Overloaded" is a GLOBAL Anthropic capacity error: every account talks
// to the same overloaded API, so it hits "all threads" at once and rotating
// accounts is pointless (and would wrongly burn the limit-rotation budget). The
// right response is to wait and retry the SAME session, giving Anthropic time to
// recover. We respawn via the proven sendFollowUp() resume path after an
// exponential backoff, bounded so a sustained outage eventually parks the
// objective for human review instead of looping forever. (2026-06-22)
const OVERLOAD_RESUME_MESSAGE =
  'AUTO-RETRY: the AI service returned an overloaded or server error (HTTP 529 / 5xx): a transient ' +
  'capacity issue on the provider\u2019s side, not a problem with your work or your account. You have been ' +
  'automatically resumed. Continue exactly where you left off and carry on to completion. No work was lost.'

const MAX_OVERLOAD_RETRIES = 4
const OVERLOAD_BACKOFF_MS = [5_000, 15_000, 45_000, 90_000]

/** True while a 529 backoff respawn is scheduled — the poller skips re-handling
 *  the (currently dead) tmux session during the wait so it isn't double-routed. */
export function isOverloadRetryPending(sessionId: string): boolean {
  return overloadRetryPending.has(sessionId)
}

// obj 902850: while a backoff is counting down the card reads "Retrying" with the
// attempt number, instead of a silent `working` with a dead process.
registerRuntimeWaitSource({
  overloadRetry: (sessionId) => overloadRetryPending.has(sessionId)
    ? { attempt: Math.max(1, overloadRetryCounts.get(sessionId) || 1), max: MAX_OVERLOAD_RETRIES }
    : null,
})

export type OverloadOutcome = 'retrying' | 'skipped'

/**
 * Attempt to ride out an Anthropic 529 by retrying the same session after a
 * backoff.
 * - 'retrying' → a delayed resume is scheduled (caller keeps status 'working')
 * - 'skipped'  → no seat of the card's engine, or retry budget exhausted (caller parks in review)
 */
export function autoResumeOnOverload(sessionId: string, objective: Objective): OverloadOutcome {
  // obj 902850: every engine retries. An overloaded / 5xx answer is a transient
  // provider error on any of them, and the retry is the SAME session through
  // sendFollowUp, which re-picks a seat of the card's own engine (never another
  // engine). Before, a Codex / Grok / Gemini card dropped straight into review
  // on the first one. An engine with no seat at all has nothing to retry on.
  const engine = getModelEngine(objective.model)
  if (engine !== 'claude' && seatCount(engine) === 0) return 'skipped'

  const count = overloadRetryCounts.get(sessionId) || 0
  if (count >= MAX_OVERLOAD_RETRIES) {
    console.warn(`[session-manager] Overload retry budget (${MAX_OVERLOAD_RETRIES}) exhausted for ${sessionId} — parking for human review`)
    overloadRetryCounts.delete(sessionId)
    return 'skipped'
  }

  const delay = OVERLOAD_BACKOFF_MS[Math.min(count, OVERLOAD_BACKOFF_MS.length - 1)]
  overloadRetryCounts.set(sessionId, count + 1)
  overloadRetryPending.add(sessionId)
  console.log(`[session-manager] AI service overloaded (529 / 5xx) — retrying objective ${objective.id} (session ${sessionId}) in ${delay / 1000}s (attempt ${count + 1}/${MAX_OVERLOAD_RETRIES})`)

  setTimeout(() => {
    overloadRetryPending.delete(sessionId)
    try {
      // Re-read the objective: a human may have moved it (done/review/cancelled)
      // during the backoff, in which case we must NOT resurrect it.
      const fresh = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(objective.id) as Objective | undefined
      const obj = fresh || objective
      if (obj.status !== 'working') {
        console.log(`[session-manager] Overload retry for ${sessionId} aborted — objective ${objective.id} no longer working (status=${obj.status})`)
        return
      }
      noteStartReason(obj.id, 'resume_after_overload', 'auto-resume')
      sendFollowUp(sessionId, OVERLOAD_RESUME_MESSAGE, obj)
    } catch (err) {
      // A FollowUpQueuedError here means every seat of the engine is busy: the
      // card is in the seat queue, reads "Waiting for seat", and the drain
      // resumes it (services/seat-wait.ts). Anything else falls to the poller.
      console.error(`[session-manager] Overload retry respawn failed for ${sessionId}:`, err)
    }
  }, delay)

  return 'retrying'
}

// ── Auto-continue on max-turns exhaustion (obj 1487) ──
//
// The per-spawn `--max-turns` cap (SPAWN_MAX_TURNS) is an ST3 runaway backstop.
// When a PRODUCTIVE worker clips it, the CLI exits with an `error_max_turns`
// result and handleSessionDeath flags turnsExhausted — but the work is healthy
// and merely paused, so we resume the SAME session (claude --resume via the
// proven sendFollowUp path) and let it carry on, instead of dumping it to a
// manual Resume in `review`.
//
// obj 905406: continued by PROGRESS, not by a fixed count (turn-cap-continue.ts).
// A run that made progress since the last continuation point resumes silently;
// one that made none is still continued, but after TURN_CAP_STALL_CONTINUES
// such continuations in a row (or at the card cost cap) we stop and fall
// through to normal review routing, with one plain line in the thread. The cumulative cost/token
// ceilings and the idle/wall-clock watchdog bound runaways independently, so
// this can never spin forever even if mis-tuned. The counter is durable
// (session_retry_counters) and cleared on any non-turns death.
//
// obj 902852: which engines this covers is ONE list, TURN_CAP_ENGINES. An
// engine is on it only when OUR spawn command gives its CLI a turn cap
// (`buildClaudeCommand`: Claude and Grok get `--max-turns`) and the CLI can
// resume the same session. Codex has no turn cap at all, so it never stops this
// way. Gemini's CLI (agy) has no turn cap either; its only per-run stop is the
// time limit, which is reported on the card (session-end-reason `runTimedOut`)
// and is not continued automatically.
export const TURN_CAP_ENGINES: ReadonlySet<string> = new Set(['claude', 'grok'])

export type TurnsOutcome = 'continued' | 'exhausted' | 'skipped'

/**
 * What the caller measured at the continuation point (obj 905406). Everything
 * is optional so the function stays usable without a transcript: no context =
 * no progress seen, no cost cap hit, nothing queued.
 */
export interface TurnsContinueContext {
  /** Real progress since the last continuation point (stall-watchdog `measureSegmentProgress`). */
  progressed?: boolean
  /** The card cost cap is reached: the guard's own sentence. */
  costCapReason?: string | null
  /** Called only when continuing: claim the messages queued on the card, as session text. */
  takeQueued?: () => string | null
  /** Called only when continuing, before the resume: write the grey "Continued" marker. */
  markContinued?: () => void
  /** Called once when stopping for a real reason, with the one plain thread message. */
  onStop?: (reason: TurnCapStopReason, message: string) => void
}

/**
 * Continue a session that hit its per-run turn cap, by progress (obj 905406).
 * - 'continued' → resumed the SAME session silently (caller keeps status 'working')
 * - 'exhausted' → a real stop: stalled (no progress across TURN_CAP_STALL_CONTINUES
 *                 continuations in a row), the card cost cap, or the off switch
 *                 (caller routes to review)
 * - 'skipped'   → an engine we give no turn cap, or one with no seat (caller routes
 *                 to review; the card's end reason says why it stopped)
 */
export function autoResumeOnTurns(sessionId: string, objective: Objective, ctx: TurnsContinueContext = {}): TurnsOutcome {
  const engine = getModelEngine(objective.model)
  if (!TURN_CAP_ENGINES.has(engine)) return 'skipped'
  // The continue is the SAME session through sendFollowUp, which re-picks a seat
  // of the card's own engine (never another engine). No seat = nothing to run on.
  if (engine !== 'claude' && seatCount(engine) === 0) return 'skipped'

  const count = turnsContinueCounts.get(sessionId) || 0
  const decision = decideTurnCapContinue({
    // MAX_TURNS_AUTO_CONTINUE is the off switch only: 0 / negative / NaN = never continue.
    enabled: decideTurnsContinue({ count: 0, max: MAX_TURNS_AUTO_CONTINUE }).continue,
    progressed: ctx.progressed === true,
    noProgressContinues: count,
    costCapReason: ctx.costCapReason ?? null,
  })
  if (decision.action === 'stop') {
    console.warn(`[session-manager] Turn cap: not continuing ${sessionId} (${decision.reason}) — routing to review`)
    turnsContinueCounts.delete(sessionId)
    if (decision.message) {
      try { ctx.onStop?.(decision.reason, decision.message) } catch (err) { console.error('[session-manager] turn cap stop message failed:', err) }
    }
    return 'exhausted'
  }

  if (decision.noProgressContinues > 0) turnsContinueCounts.set(sessionId, decision.noProgressContinues)
  else turnsContinueCounts.delete(sessionId)
  console.log(`[session-manager] Continuing objective ${objective.id} (session ${sessionId}, ${engine}) after the turn cap (progress: ${ctx.progressed === true}, no-progress continuations in a row: ${decision.noProgressContinues}/${TURN_CAP_STALL_CONTINUES})`)
  noteStartReason(objective.id, 'turns_continue', 'auto-resume')
  // Messages people queued on the card while the worker ran are read NOW, at
  // the continuation point, not after the whole run ends.
  const queued = ctx.takeQueued?.() ?? null
  const marked = !!ctx.markContinued
  ctx.markContinued?.()
  const opts = marked || queued
    ? { skipJsonl: marked, ...(queued ? { sessionTextOverride: `${TURN_CAP_RESUME_TEXT}\n\n${queued}` } : {}) }
    : undefined
  if (opts) sendFollowUp(sessionId, TURN_CAP_RESUME_TEXT, objective, opts)
  else sendFollowUp(sessionId, TURN_CAP_RESUME_TEXT, objective)
  return 'continued'
}
