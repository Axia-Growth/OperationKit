/**
 * Verification strip (L-27 B2, obj 902848): what a person needs to verify a
 * finished card without leaving the page they are on.
 *
 *   GET /api/objectives/:id/verification  →  CardVerification
 *
 * The shapes and the plain-language labels live here so the server, the strip
 * component and their tests agree. Read-only: nothing here changes a card.
 */
import type { DeliveryPipeline } from './delivery-status.js'

/** objective_prs.state, or what GitHub said a moment ago when that is newer. */
export type VerificationPrState = 'open' | 'merged' | 'closed' | 'unknown'

/**
 * The check rollup of one PR, as read from GitHub.
 *  - passed      every check passed (or was skipped)
 *  - failed      at least one check failed (`failed` names them)
 *  - pending     none failed, at least one still running (`pending` names them)
 *  - none        GitHub reports no checks on this PR
 *  - unreadable  GitHub could not be read just now: NEVER shown as passed
 *  - not_read    not asked (the card has more PRs than one read covers)
 */
export type VerificationChecksState = 'passed' | 'failed' | 'pending' | 'none' | 'unreadable' | 'not_read'

export interface VerificationChecks {
  state: VerificationChecksState
  failed: string[]
  pending: string[]
  /** GitHub mergeStateStatus (CLEAN, BLOCKED, BEHIND, DIRTY …) for an open PR, else null. */
  merge_state: string | null
  /** When GitHub was read (ISO). Null when it was not read or could not be read. */
  checked_at: string | null
  /** Plain words for `unreadable` / `not_read`. */
  reason?: string
}

export interface VerificationPr {
  number: number
  url: string | null
  repo: string | null
  title: string | null
  state: VerificationPrState
  checks: VerificationChecks
}

export type VerificationReviewVerdict = 'pass' | 'fail' | 'blocked'

export interface VerificationReview {
  verdict: VerificationReviewVerdict | null
  /** obj 904958: the runner stopped the card (time limit, cost limit) and nothing reviewed it: the plain sentence. Absent or null = no stop. */
  stop?: string | null
  /** The reviewer's findings (secret-redacted, clipped). */
  findings: string | null
  findings_truncated: boolean
  /** An AI review is running or due and has not given a verdict yet. */
  pending: boolean
  iteration: number
  /** The commit the verdict read, when recorded. */
  head_sha: string | null
  /**
   * obj 902852: whether an AI review can be asked for right now, so a parked
   * review is never a dead end. `first` = the card has no verdict yet; `again` =
   * its fail or blocked verdict may be reviewed again (a fail kept over a
   * partial pass, a review that could not run its checks, a card with no pull
   * request). Absent or null = no button. Asking only STARTS a reviewer.
   */
  request?: 'first' | 'again' | null
}

/** The button's words for {@link VerificationReview.request}. */
export function reviewRequestLabel(request: 'first' | 'again'): string {
  return request === 'again' ? 'Ask for another AI review' : 'Ask for an AI review'
}

export interface VerificationArtifact {
  exists: boolean
  /** The first part of ARTIFACT.md (secret-redacted). */
  preview: string | null
  truncated: boolean
  size: number | null
  modified_at: string | null
}

export interface CardVerification {
  objective_id: number
  status: string
  prs: VerificationPr[]
  review: VerificationReview
  artifact: VerificationArtifact
  /**
   * obj 902857: the shipping pipeline (PR merged, Public repo synced, Live on
   * server) for a card with a pull request on this install's own code. Null or
   * absent = no pipeline (no such pull request).
   */
  delivery?: DeliveryPipeline | null
}

export type VerificationTone = 'ok' | 'warn' | 'bad' | 'neutral'

export interface VerificationChip {
  key: 'pr' | 'checks' | 'review' | 'artifact'
  text: string
  tone: VerificationTone
}

const PR_STATE_WORDS: Record<VerificationPrState, string> = {
  merged: 'merged',
  open: 'open, not merged',
  closed: 'closed, not merged',
  unknown: 'merged state not known',
}

export function prStateText(state: VerificationPrState): string {
  return PR_STATE_WORDS[state]
}

export function prStateTone(state: VerificationPrState): VerificationTone {
  return state === 'merged' ? 'ok' : state === 'open' ? 'warn' : state === 'closed' ? 'bad' : 'neutral'
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function checksText(c: VerificationChecks): string {
  switch (c.state) {
    case 'passed': return 'Checks passed'
    case 'failed': return c.failed.length ? `${count(c.failed.length, 'check', 'checks')} failed` : 'Checks failed'
    case 'pending': return c.pending.length ? `${count(c.pending.length, 'check', 'checks')} still running` : 'Checks still running'
    case 'none': return 'No checks reported'
    case 'unreadable': return 'Checks could not be read'
    case 'not_read': return 'Checks not read'
  }
}

export function checksTone(c: VerificationChecks): VerificationTone {
  return c.state === 'passed' ? 'ok' : c.state === 'failed' ? 'bad' : c.state === 'pending' || c.state === 'unreadable' ? 'warn' : 'neutral'
}

export function reviewText(r: VerificationReview): string {
  // obj 904958: a runner stop is shown in its own words, never as a review verdict.
  if (r.stop) return r.verdict === 'fail' ? `AI review failed. ${r.stop}` : r.stop
  if (r.verdict === 'pass') return 'AI review passed'
  if (r.verdict === 'fail') return 'AI review failed'
  if (r.verdict === 'blocked') return 'AI review could not check the work'
  return r.pending ? 'AI review not finished' : 'No AI review'
}

export function reviewTone(r: VerificationReview): VerificationTone {
  if (r.verdict === 'pass') return 'ok'
  if (r.verdict === 'fail') return 'bad'
  if (r.verdict === 'blocked' || r.pending || r.stop) return 'warn'
  return 'neutral'
}

/** The worst check state across a card's PRs, for the one-line summary. */
export function worstChecks(prs: VerificationPr[]): VerificationChecks | null {
  const order: VerificationChecksState[] = ['failed', 'unreadable', 'pending', 'not_read', 'none', 'passed']
  let worst: VerificationChecks | null = null
  for (const p of prs) {
    if (!worst || order.indexOf(p.checks.state) < order.indexOf(worst.state)) worst = p.checks
  }
  return worst
}

/** The compact line: one chip each for the PR, its checks, the AI review and ARTIFACT.md. */
export function verificationChips(v: CardVerification): VerificationChip[] {
  const chips: VerificationChip[] = []
  if (v.prs.length === 0) {
    chips.push({ key: 'pr', text: 'No pull request', tone: 'neutral' })
  } else if (v.prs.length === 1) {
    const p = v.prs[0]
    chips.push({ key: 'pr', text: `PR ${p.number} ${prStateText(p.state)}`, tone: prStateTone(p.state) })
  } else {
    const merged = v.prs.filter(p => p.state === 'merged').length
    chips.push({
      key: 'pr',
      text: `${v.prs.length} pull requests, ${merged} merged`,
      tone: merged === v.prs.length ? 'ok' : v.prs.some(p => p.state === 'closed') ? 'bad' : 'warn',
    })
  }
  const worst = worstChecks(v.prs)
  if (worst) chips.push({ key: 'checks', text: checksText(worst), tone: checksTone(worst) })
  chips.push({ key: 'review', text: reviewText(v.review), tone: reviewTone(v.review) })
  chips.push({ key: 'artifact', text: v.artifact.exists ? 'ARTIFACT.md' : 'No ARTIFACT.md', tone: 'neutral' })
  return chips
}

/** True when there is nothing at all to verify yet (no PR, no review, no artifact). */
export function verificationIsEmpty(v: CardVerification): boolean {
  return v.prs.length === 0 && v.review.verdict == null && !v.review.pending && !v.artifact.exists
}
