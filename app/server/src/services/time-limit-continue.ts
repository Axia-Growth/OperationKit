/**
 * Auto-continue a card whose run was ended by its time limit (obj 904927).
 *
 * Before this, a card stopped by its time limit stayed stopped even when its
 * branch already held work, and somebody had to restart it by hand
 * (cards #904921, #904922, #904925 on 2026-12-22).
 *
 * Now, when `enforceRunningCeiling` stops a card on its TIME limit and the
 * card's branch has commits (or the card has a pull request), the server
 * restarts the card by itself through the existing restart path (the same
 * internal "message a card" route `card_restart` uses), telling the worker to
 * carry on from the branch.
 *
 * The rules, all in this file:
 *
 *  - **Off until an admin switches it on.** A continuation runs the card past
 *    its time limit, so it is the admin's call, not this code's:
 *    `settings.job_time_limit_auto_continue:<workspace>`, else
 *    `settings.job_time_limit_auto_continue` (`1` = on). Nothing seeds either.
 *  - **Bounded.** At most `MAX_TIME_LIMIT_CONTINUES` (2) continuations per card,
 *    counted durably (`objective_job_attempts`, kind `time_limit_continue`) and
 *    never reset. Each one allows the card ONE more allowance of its own limit
 *    (`evaluateCeiling`), so a card with a 30-minute limit runs 90 minutes at the
 *    very most. After the bound the card stops and reports as before.
 *  - **Only a time-limit stop.** A cost stop, a stop the worker reported itself
 *    (a stop condition), or any other end is never continued here.
 *  - **Only with work on the branch.** No commits and no pull request = nothing
 *    to continue from, so the card stays stopped.
 *  - **Never past a gate.** A card with an open decision, a delegator card, or a
 *    card that is closed is not continued. The restart goes through the normal
 *    restart path, so the GitHub access pre-start check, seats and usage-limit
 *    handling, and locked statuses apply as they do to any restart. Merge hold
 *    is untouched: this code never merges and never deploys.
 *  - **Said on the card.** Every continuation is a message on the card thread
 *    (the restart message itself) and an activity line; a refusal is an
 *    activity line.
 */
import type { Database } from 'better-sqlite3'
import { readSetting } from '../lib/settings.js'
import { bumpAttempt, getAttempts, releaseAttempt, resolveConfiguredCeiling } from './job-accounting.js'

/** The fixed upper bound on continuations per card. Not a setting. */
export const MAX_TIME_LIMIT_CONTINUES = 2

export const TIME_LIMIT_AUTO_CONTINUE_KEY = 'job_time_limit_auto_continue'

export function timeLimitAutoContinueKey(workspace: string): string {
  return `${TIME_LIMIT_AUTO_CONTINUE_KEY}:${workspace}`
}

function parseSwitch(raw: string | null): boolean | null {
  if (raw == null) return null
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'off') return false
  return null
}

export interface TimeLimitAutoContinueSwitch {
  enabled: boolean
  source: 'workspace' | 'default' | 'none'
}

/** Workspace switch first, then the install-wide one. Not saved anywhere = off. */
export function resolveTimeLimitAutoContinue(db: Database, workspace: string | null | undefined): TimeLimitAutoContinueSwitch {
  if (workspace) {
    const own = parseSwitch(readSetting(db, timeLimitAutoContinueKey(workspace)))
    if (own !== null) return { enabled: own, source: 'workspace' }
  }
  const all = parseSwitch(readSetting(db, TIME_LIMIT_AUTO_CONTINUE_KEY))
  if (all !== null) return { enabled: all, source: 'default' }
  return { enabled: false, source: 'none' }
}

export function timeLimitContinuesUsed(db: Database, objectiveId: number): number {
  return getAttempts(db, objectiveId, 'time_limit_continue')
}

/** The card fields this module reads. */
export interface ContinueCard {
  id: number
  status: string
  workspace?: string | null
  delegate_mode?: number | boolean | null
  pr_number?: number | null
  pr_url?: string | null
}

/** What the caller measured at the moment of the stop. */
export interface TimeLimitStopFacts {
  /** True only when the TIME limit ended the run (not the cost budget, not the worker). */
  timeLimitStop: boolean
  /** The card's branch has commits ahead of main. Read BEFORE the worktree is torn down. */
  branchHasCommits: boolean
}

export type ContinueRefusalCode =
  | 'not_time_limit'
  | 'switched_off'
  | 'no_time_limit'
  | 'delegator'
  | 'not_stopped'
  | 'open_decision'
  | 'no_branch_work'
  | 'bound_reached'

export type ContinueDecision =
  | { continue: true; attempt: number; of: number; limitMinutes: number }
  | { continue: false; code: ContinueRefusalCode; reason: string }

function hasPr(card: ContinueCard): boolean {
  return card.pr_number != null || (typeof card.pr_url === 'string' && card.pr_url.trim() !== '')
}

/**
 * May this card be continued after its time limit ended the run? Pure read: it
 * changes nothing. `card` is the row as it stands AFTER the stop was written.
 */
export function decideTimeLimitContinue(db: Database, card: ContinueCard, facts: TimeLimitStopFacts): ContinueDecision {
  const no = (code: ContinueRefusalCode, reason: string): ContinueDecision => ({ continue: false, code, reason })
  if (!facts.timeLimitStop) return no('not_time_limit', 'the run was not ended by the time limit')
  if (!resolveTimeLimitAutoContinue(db, card.workspace).enabled) {
    return no('switched_off', 'continuing after the time limit is switched off (an admin switches it on)')
  }
  const ceiling = resolveConfiguredCeiling(db, card.id, card.workspace)
  if (ceiling.wallclockMs === null) return no('no_time_limit', 'the card has no time limit')
  if (card.delegate_mode) return no('delegator', 'a delegator card is not continued')
  // The stop parks the card in review. Anything else means somebody or something
  // already moved it (closed, cancelled, restarted): leave it alone.
  if (card.status !== 'review') return no('not_stopped', `the card is ${card.status}, not stopped at its time limit`)
  if (db.prepare("SELECT 1 FROM decisions WHERE objective_id = ? AND state = 'open' LIMIT 1").get(card.id)) {
    return no('open_decision', 'the card has an open decision waiting for a person')
  }
  if (!facts.branchHasCommits && !hasPr(card)) {
    return no('no_branch_work', 'its branch has no commits and it has no pull request, so there is nothing to continue from')
  }
  const used = timeLimitContinuesUsed(db, card.id)
  if (used >= MAX_TIME_LIMIT_CONTINUES) {
    return no('bound_reached', `it was already continued ${used} time${used === 1 ? '' : 's'}, the most a card gets (${MAX_TIME_LIMIT_CONTINUES})`)
  }
  return { continue: true, attempt: used + 1, of: MAX_TIME_LIMIT_CONTINUES, limitMinutes: Math.round(ceiling.wallclockMs / 60_000) }
}

/** The message the worker gets, and the line the person reads on the card thread. */
export function timeLimitContinueMessage(d: { attempt: number; of: number; limitMinutes: number }): string {
  const left = d.of - d.attempt
  return (
    `AUTO-CONTINUE ${d.attempt} of ${d.of}: this card's ${d.limitMinutes}-minute time limit ended the last run while work was on its branch. ` +
    `The server restarted it by itself with ${d.limitMinutes} more minutes. Continue from the card's branch and pull request: read what is already committed, ` +
    'do not start over, commit and push as you go, and finish what is left. ' +
    'Every rule on this card still applies (stop conditions, merge hold, decisions): this is not an approval of any merge or deploy. ' +
    (left > 0
      ? `If the limit ends this run too, the card is continued ${left} more time${left === 1 ? '' : 's'} at most.`
      : 'This is the last automatic continuation: if the limit ends this run too, the card stops for a person.')
  )
}

export interface ContinueDeps {
  /** The existing restart path: message the card, which restarts its worker. */
  restart: (objectiveId: number, message: string) => Promise<{ ok: boolean; reason?: string }>
  /** One activity line on the card. Never throws. */
  note: (objectiveId: number, title: string, detail: string, metadata: Record<string, unknown>) => void
}

export type ContinueOutcome =
  | { continued: true; attempt: number; of: number }
  | { continued: false; code: ContinueRefusalCode | 'restart_refused'; reason: string }

/**
 * Decide, and when allowed restart the card through the normal restart path.
 * The continuation is counted BEFORE the restart (the extra allowance must be in
 * place when the worker starts) and given back when the restart is refused.
 */
export async function continueAfterTimeLimit(db: Database, card: ContinueCard, facts: TimeLimitStopFacts, deps: ContinueDeps): Promise<ContinueOutcome> {
  const decision = decideTimeLimitContinue(db, card, facts)
  if (!decision.continue) {
    // A stop that had nothing to do with the time limit, or a switch that is off, is not worth a line.
    if (decision.code !== 'not_time_limit' && decision.code !== 'switched_off' && decision.code !== 'no_time_limit') {
      deps.note(card.id, `Card #${card.id} was not continued after its time limit: ${decision.reason}`, decision.reason, { kind: 'time_limit_continue_skipped', code: decision.code })
    }
    return { continued: false, code: decision.code, reason: decision.reason }
  }
  bumpAttempt(db, card.id, 'time_limit_continue')
  let r: { ok: boolean; reason?: string }
  try {
    r = await deps.restart(card.id, timeLimitContinueMessage(decision))
  } catch (err) {
    r = { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
  if (!r.ok) {
    releaseAttempt(db, card.id, 'time_limit_continue')
    const reason = `the restart was refused: ${r.reason ?? 'unknown reason'}`
    deps.note(card.id, `Card #${card.id} was not continued after its time limit: ${reason}`, reason, { kind: 'time_limit_continue_skipped', code: 'restart_refused' })
    return { continued: false, code: 'restart_refused', reason }
  }
  deps.note(
    card.id,
    `Card #${card.id} continued by the server after its time limit (${decision.attempt} of ${decision.of})`,
    `The ${decision.limitMinutes}-minute time limit ended the run with work on the branch; restarted from the branch with ${decision.limitMinutes} more minutes.`,
    { kind: 'time_limit_continued', attempt: decision.attempt, of: decision.of, limit_minutes: decision.limitMinutes },
  )
  return { continued: true, attempt: decision.attempt, of: decision.of }
}
