/**
 * obj 904958 — a stop that is not a review is not shown as a review verdict.
 *
 * When the RUNNER stops a card (its time limit, its cost limit, a session that
 * produced nothing) no review took place. Before this card the runner wrote
 * `ai_review_verdict = 'blocked'` with its own text in `ai_review_findings`,
 * and a later reader took "ai: blocked" for a failed review (cards #904927,
 * #904934 and nine more on 2026-12-22).
 *
 * The stop now lives in `objectives.blocked_reason` (one of the values below,
 * the field that already says WHY a card is blocked) with the runner's plain
 * text in `objectives.stop_detail`. This file is the ONE helper every surface
 * reads, so the wording and the old-row rule cannot drift apart:
 *
 *  - new rows:  `blocked_reason` is one of {@link RUN_STOP_REASONS}.
 *  - old rows:  nothing is rewritten. A stored `blocked` verdict with NO
 *               `blocked_reason` whose findings START with the runner's own
 *               ceiling sentence is read as that limit stop.
 *
 * Fail-safe: anything not recognised here is not a stop, so a real `fail` or a
 * real reviewer `blocked` keeps today's behaviour and is never hidden.
 */

/** objectives.blocked_reason: the runner stopped the card at its time limit. */
export const STOP_TIME_LIMIT = 'time-limit'
/** objectives.blocked_reason: the runner stopped the card at its cost limit. */
export const STOP_COST_LIMIT = 'cost-limit'
/** objectives.blocked_reason: the runner stopped the card for another non-review cause (no output, refusal, a failed start). */
export const STOP_RUNNER = 'runner-stop'

export const RUN_STOP_REASONS = [STOP_TIME_LIMIT, STOP_COST_LIMIT, STOP_RUNNER] as const
export type RunStopReason = (typeof RUN_STOP_REASONS)[number]
export type RunStopKind = 'time_limit' | 'cost_limit' | 'other'

/** The short chip words for a stop (board card, loop row). The full sentence is `RunStop.text`. */
export const RUN_STOP_SHORT_LABEL: Record<RunStopKind, string> = {
  time_limit: 'Stopped at time limit',
  cost_limit: 'Stopped at cost limit',
  other: 'Stopped, not reviewed',
}

export interface RunStop {
  kind: RunStopKind
  /** The matching `blocked_reason` value (what a new row stores). */
  reason: RunStopReason
  /** One plain sentence for a person, ending "Not reviewed." */
  text: string
  /** True when this was derived from an old row's findings text, not a stored stop reason. */
  legacy: boolean
}

/** The card fields the stop rule reads. All optional: a missing field is never a stop. */
export interface RunStopInput {
  status?: string | null
  ai_review_verdict?: string | null
  ai_review_findings?: string | null
  blocked_reason?: string | null
  stop_detail?: string | null
}

// The runner's own sentences (job-accounting.ts `evaluateCeiling`). Anchored at
// the START of the text: a reviewer that merely quotes one mid-findings is not a stop.
const WALLCLOCK_RE = /^\s*Wall-clock ceiling reached: (\d+)s used against a (\d+)s ceiling/
const COST_RE = /^\s*Cost ceiling reached: \$(\d+(?:\.\d+)?) spent against a \$(\d+(?:\.\d+)?) ceiling/

const NOT_REVIEWED = 'Not reviewed.'

function minutesLabel(seconds: number): string {
  const m = seconds / 60
  return Number.isInteger(m) ? String(m) : m.toFixed(1)
}

function money(v: string): string {
  const n = Number(v)
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : v
}

/** The plain sentence for a time-limit stop, from the runner's text when it carries the numbers. */
export function timeLimitStopText(detail: string | null | undefined): string {
  const m = WALLCLOCK_RE.exec(detail ?? '')
  if (!m) return `Stopped at its time limit. ${NOT_REVIEWED}`
  return `Stopped at the ${minutesLabel(Number(m[2]))}-minute limit (${m[1]}s of ${m[2]}s). ${NOT_REVIEWED}`
}

/** The plain sentence for a cost-limit stop. */
export function costLimitStopText(detail: string | null | undefined): string {
  const m = COST_RE.exec(detail ?? '')
  if (!m) return `Stopped at its cost limit. ${NOT_REVIEWED}`
  return `Stopped at the $${money(m[2])} cost limit ($${money(m[1])} of $${money(m[2])} spent). ${NOT_REVIEWED}`
}

/** Drop every trailing character that is in `chars`. A plain loop: linear on any input. */
function dropTrailing(s: string, chars: string): string {
  let end = s.length
  while (end > 0 && chars.includes(s[end - 1])) end--
  return end === s.length ? s : s.slice(0, end)
}

function otherStopText(detail: string | null | undefined): string {
  const first = dropTrailing((detail ?? '').trim().split(/(?<=[.!?:])\s/)[0] ?? '', '.!?:').slice(0, 160)
  return first ? `Stopped by the runner before any review: ${first}. ${NOT_REVIEWED}` : `Stopped by the runner before any review. ${NOT_REVIEWED}`
}

/** Which stop reason the runner's ceiling sentence names, or null when the text is not one. */
export function limitStopReasonInText(text: string | null | undefined): typeof STOP_TIME_LIMIT | typeof STOP_COST_LIMIT | null {
  if (WALLCLOCK_RE.test(text ?? '')) return STOP_TIME_LIMIT
  if (COST_RE.test(text ?? '')) return STOP_COST_LIMIT
  return null
}

/**
 * The runner stop on this card, or null. The ONE rule (new rows and old rows).
 * A card that has left review (restarted, queued, done) carries no stop.
 */
export function runStopOf(c: RunStopInput | null | undefined): RunStop | null {
  if (!c) return null
  if (c.status != null && c.status !== 'review') return null
  const detail = c.stop_detail ?? null
  switch (c.blocked_reason) {
    case STOP_TIME_LIMIT: return { kind: 'time_limit', reason: STOP_TIME_LIMIT, text: timeLimitStopText(detail), legacy: false }
    case STOP_COST_LIMIT: return { kind: 'cost_limit', reason: STOP_COST_LIMIT, text: costLimitStopText(detail), legacy: false }
    case STOP_RUNNER: return { kind: 'other', reason: STOP_RUNNER, text: otherStopText(detail), legacy: false }
  }
  // Old rows: only a `blocked` verdict with no reason of its own (a real
  // reviewer-unverifiable / preview-infra / spend-guard block is left alone).
  if (c.ai_review_verdict !== 'blocked' || (c.blocked_reason != null && c.blocked_reason !== '')) return null
  const legacy = limitStopReasonInText(c.ai_review_findings)
  if (legacy === STOP_TIME_LIMIT) return { kind: 'time_limit', reason: STOP_TIME_LIMIT, text: timeLimitStopText(c.ai_review_findings), legacy: true }
  if (legacy === STOP_COST_LIMIT) return { kind: 'cost_limit', reason: STOP_COST_LIMIT, text: costLimitStopText(c.ai_review_findings), legacy: true }
  return null
}

/** True for a time-limit or cost-limit stop: the kind the bots handle, never an ask to the person. */
export function isLimitStop(c: RunStopInput | null | undefined): boolean {
  const s = runStopOf(c)
  return s != null && s.kind !== 'other'
}

/** True when the stop was the TIME limit (what a time-limit continuation reads). */
export function isTimeLimitStop(c: RunStopInput | null | undefined): boolean {
  return runStopOf(c)?.kind === 'time_limit'
}

export type ShownVerdict = 'pass' | 'fail' | 'blocked' | null

/**
 * The AI review verdict to SHOW and to GATE on. A runner stop is never a
 * verdict: an old row's `blocked` reads as no verdict, and a `pass` on a card
 * the runner has since stopped does not count (the stopped run was never
 * reviewed). A real `fail` stays: it still needs a full re-review.
 */
export function reviewVerdictShown(c: RunStopInput | null | undefined): ShownVerdict {
  const v = c?.ai_review_verdict
  const stored: ShownVerdict = v === 'pass' || v === 'fail' || v === 'blocked' ? v : null
  if (!runStopOf(c)) return stored
  return stored === 'fail' ? 'fail' : null
}

/** One label for a card's review state: the stop in plain words, else the verdict word, else "not reviewed". */
export function reviewStateLabel(c: RunStopInput | null | undefined): string {
  const stop = runStopOf(c)
  const v = reviewVerdictShown(c)
  if (stop) return v === 'fail' ? `${stop.text} The last AI review failed.` : stop.text
  return v ?? 'not reviewed'
}
