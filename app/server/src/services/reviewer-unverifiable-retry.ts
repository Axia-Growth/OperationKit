/**
 * obj 902430 — what happens after the AI reviewer could not check the work.
 *
 * obj 901973 turns a reviewer `pass` it could not back up (no ARTIFACT.md, the
 * browser or test runner would not start, ...) into `blocked` with
 * `blocked_reason = 'reviewer-unverifiable'`. That is a problem with the
 * reviewer's TOOLING, not with the work, so a person must never be asked to
 * sort it out (trigger: #902416, handed to admin and shown in Needs you while
 * all six criteria had passed).
 *
 *  1. First unverifiable result → ONE automatic re-review of the same card,
 *     even when the PR head did not move (a new reviewer, a new sandbox).
 *  2. The re-review is unverifiable too (or the re-review could not start) →
 *     the card is parked in `review` as `blocked` / `reviewer-unverifiable`
 *     and handed back to its OWNER BOT: `isUnverifiableReviewHandoff` makes
 *     the bot its owner, `needs_human` false, and the needs_agent wake asks the
 *     bot for an independent review. obj 902852: a card with NO owner bot is
 *     written as an ordinary `blocked` (no `blocked_reason`), so it is the
 *     person's and shows in Needs you with the reason: before, nobody was ever
 *     woken for it and it sat in review unseen.
 *
 * A genuine `fail` never reaches this module: only a pass downgraded for
 * missing tooling carries `reviewer-unverifiable`.
 *
 * "Once" is per streak: the re-review this module starts is recorded in
 * `activity_log` (`metadata.kind = 'unverifiable_review_retry'`, `session_id`
 * = the retry reviewer). When THAT reviewer comes back unverifiable it is
 * handed off, never retried again, so the loop is bounded by construction.
 * A later review started by something else (the worker's next run, a person)
 * starts a new streak and gets its own one retry.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { skipMachineStatusWrite } from '../lib/status-lock.js'
import { cardOwnerBot } from './bots/card-owner.js'
import type { UnverifiableReason } from './reviewer-unverifiable.js'

export const UNVERIFIABLE_RETRY_KIND = 'unverifiable_review_retry'
export const UNVERIFIABLE_HANDOFF_KIND = 'unverifiable_review_handoff'

/**
 * The ask to the owner bot. Card state only (no findings text), so it is safe
 * on a needs_agent webhook too.
 */
export const INDEPENDENT_REVIEW_ASK =
  'AI review could not run its checks, twice (its sandbox, not the work). Do an independent review yourself: '
  + 'read the work (the pull request diff, or the card\'s ARTIFACT.md when there is no pull request) and run the tests, '
  + 'then move the card on or reopen it with the fixes. You may also ask for one more AI review of the same commit. '
  + 'Do not hand it to a person for this.'

/**
 * obj 902852 — the same stop on a card with NO owner bot. Nobody would ever be
 * woken for it, so it is the person's: it shows in Needs you with this reason.
 */
export const PERSON_REVIEW_ASK =
  'AI review could not run its checks, twice (its sandbox, not the work), and this card has no owner agent to check it. '
  + 'It is yours: look at the work yourself, ask for another AI review, or send the card back to the worker.'

/** activity_log `metadata.kind` of the one automatic full re-review after a partial pass (obj 902852). */
export const PARTIAL_PASS_RETRY_KIND = 'partial_pass_review_retry'

export type UnverifiableNext =
  | { action: 'retry' }
  | { action: 'handoff'; cause: 'retry_spent' | 'retry_failed' }

/** Pure: retry once, unless the review being judged IS that one retry. */
export function decideUnverifiableNext(input: { isRetryResult: boolean }): UnverifiableNext {
  return input.isRetryResult ? { action: 'handoff', cause: 'retry_spent' } : { action: 'retry' }
}

function isRetrySession(db: Database.Database, objectiveId: number, reviewerSessionId: string | null | undefined, kind: string): boolean {
  if (!reviewerSessionId) return false
  try {
    return !!db.prepare(
      `SELECT 1 FROM activity_log
        WHERE objective_id = ? AND session_id = ? AND json_extract(metadata, '$.kind') = ?
        LIMIT 1`,
    ).get(objectiveId, reviewerSessionId, kind)
  } catch {
    return false
  }
}

/** Was this reviewer session started by the automatic unverifiable retry? */
export function isUnverifiableRetrySession(db: Database.Database, objectiveId: number, reviewerSessionId: string | null | undefined): boolean {
  return isRetrySession(db, objectiveId, reviewerSessionId, UNVERIFIABLE_RETRY_KIND)
}

/** Was this reviewer session started by the automatic re-review after a partial pass? */
export function isPartialPassRetrySession(db: Database.Database, objectiveId: number, reviewerSessionId: string | null | undefined): boolean {
  return isRetrySession(db, objectiveId, reviewerSessionId, PARTIAL_PASS_RETRY_KIND)
}

function logActivity(db: Database.Database, obj: Objective, sessionId: string | null, title: string, detail: string, meta: Record<string, unknown>): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, ?, 'milestone', ?, ?, ?)`,
    ).run(obj.project || 'unknown', obj.workspace, obj.id, sessionId, title, detail, JSON.stringify(meta))
  } catch (err) {
    console.warn(`[reviewer-unverifiable-retry] activity_log write failed for obj ${obj.id}:`, (err as Error).message)
  }
}

export interface RetryDeps {
  /** Spawns the reviewer; returns its session id (session-manager's spawnReviewerSession). */
  spawnReviewer: (objective: Objective) => Promise<string>
  /** Stops a reviewer that lost the race (the card moved while it spawned). */
  stopSession?: (sessionId: string) => Promise<void>
  /** Records the PR head the new reviewer reads (obj 901455). Best-effort. */
  captureHead?: (objective: Objective, reviewerSessionId: string) => void
}

export type RetryResult = { ok: true; reviewerSessionId: string; iteration: number } | { ok: false; detail: string }

/**
 * Start one automatic re-review. The card stays in `ai_review` with a new
 * reviewer session; the worker is not touched. Conditional on the card still
 * being on the reviewer that just ended, so a person who moved it meanwhile
 * wins and the stray reviewer is stopped.
 */
async function startAutomaticReReview(
  db: Database.Database,
  obj: Objective,
  deps: RetryDeps,
  log: (reviewerSessionId: string, iteration: number, firstSession: string | null | undefined) => void,
): Promise<RetryResult> {
  const firstSession = obj.ai_review_session_id
  const iteration = (obj.ai_review_iteration || 0) + 1
  // The reviewer prompt reads the iteration, so it must see the bumped value.
  const target = { ...obj, ai_review_iteration: iteration } as Objective
  let reviewerSessionId: string
  try {
    reviewerSessionId = await deps.spawnReviewer(target)
  } catch (err) {
    return { ok: false, detail: `reviewer did not start: ${(err as Error).message}` }
  }
  if (skipMachineStatusWrite(db, obj.id)) {
    if (deps.stopSession) await deps.stopSession(reviewerSessionId).catch(() => {})
    return { ok: false, detail: 'card is locked against machine writes' }
  }
  const r = db.prepare(
    `UPDATE objectives SET
       status = 'ai_review',
       ai_review_session_id = ?,
       ai_review_verdict = NULL,
       ai_review_findings = NULL,
       ai_review_iteration = ?,
       ai_review_head_sha = NULL,
       blocked_reason = NULL,
       updated_at = datetime('now')
     WHERE id = ? AND status = 'ai_review' AND ai_review_session_id = ?`,
  ).run(reviewerSessionId, iteration, obj.id, firstSession)
  if (r.changes === 0) {
    if (deps.stopSession) await deps.stopSession(reviewerSessionId).catch(() => {})
    return { ok: false, detail: 'card moved while the re-review started' }
  }
  try { deps.captureHead?.(target, reviewerSessionId) } catch { /* best-effort */ }
  log(reviewerSessionId, iteration, firstSession)
  return { ok: true, reviewerSessionId, iteration }
}

/** The one automatic re-review after a reviewer that could not check the work (obj 902430). */
export async function retryUnverifiableReview(
  db: Database.Database,
  obj: Objective,
  reasons: UnverifiableReason[],
  deps: RetryDeps,
): Promise<RetryResult> {
  const kinds = reasons.map(x => x.kind)
  return startAutomaticReReview(db, obj, deps, (reviewerSessionId, iteration, firstSession) => logActivity(
    db, obj, reviewerSessionId,
    'AI review retried: the reviewer could not check the work',
    `The AI reviewer passed but could not check the work (${kinds.join(', ')}). One automatic re-review started (iteration ${iteration}); the work session was not re-run.`,
    { kind: UNVERIFIABLE_RETRY_KIND, first_session_id: firstSession, reasons: kinds, iteration },
  ))
}

/**
 * obj 902852 — the one automatic FULL re-review after a partial pass was held
 * (verdict-stickiness.ts). The fail is NOT lifted by starting it: the held
 * review row keeps every unchecked criterion as `fail`, and the new reviewer's
 * pass counts only when it marks each of them `[PASS]`. Its own result is never
 * retried (`isPartialPassRetrySession`), so this cannot loop.
 */
export async function retryPartialPassReview(
  db: Database.Database,
  obj: Objective,
  unchecked: string[],
  deps: RetryDeps,
): Promise<RetryResult> {
  return startAutomaticReReview(db, obj, deps, (reviewerSessionId, iteration, firstSession) => logActivity(
    db, obj, reviewerSessionId,
    'AI review started again: the last pass did not re-check what had failed',
    `The earlier review failed. The review after it said pass without re-checking ${unchecked.join(', ')}, so the fail was kept and one full new review started by itself (iteration ${iteration}). The work session was not re-run.`,
    { kind: PARTIAL_PASS_RETRY_KIND, first_session_id: firstSession, unchecked, iteration },
  ))
}

/** The note stored at the top of the card's review findings on handoff. */
export function handoffFindingsNote(ownerLabel: string | null, cause: 'retry_spent' | 'retry_failed', retryDetail?: string): string {
  const how = cause === 'retry_spent'
    ? 'The automatic re-review could not check the work either.'
    : `The automatic re-review did not start${retryDetail ? ` (${retryDetail})` : ''}.`
  // obj 902852: no owner bot means nobody would ever be woken for it. It is the
  // person's, with the reason in plain words.
  if (!ownerLabel) return `> This card needs you. ${how}\n> ${PERSON_REVIEW_ASK}`
  return `> Handed back to its owner bot, ${ownerLabel}, for an independent review — not to a person. ${how}\n> ${INDEPENDENT_REVIEW_ASK}`
}

/**
 * Record the handoff on the card (activity line). The status write itself is
 * the poller's existing blocked write; ownership follows from
 * `blocked_reason = 'reviewer-unverifiable'` (shared `isUnverifiableReviewHandoff`).
 * Nobody is assigned: the assignees are left exactly as they were.
 */
export function noteUnverifiableHandoff(
  db: Database.Database,
  obj: Objective,
  reasons: UnverifiableReason[],
  cause: 'retry_spent' | 'retry_failed',
  retryDetail?: string,
): { ownerBot: string | null; note: string } {
  let ownerBot: string | null = null
  try {
    const owner = cardOwnerBot(obj as Parameters<typeof cardOwnerBot>[0], db)
    ownerBot = owner ? (owner.name || owner.botId) : null
  } catch { ownerBot = null }
  const note = handoffFindingsNote(ownerBot, cause, retryDetail)
  logActivity(
    db, obj, obj.ai_review_session_id ?? null,
    ownerBot ? `Independent review requested from ${ownerBot}` : 'AI review could not check this card: it needs you',
    note.replace(/^> /gm, ''),
    { kind: UNVERIFIABLE_HANDOFF_KIND, owner_bot: ownerBot, cause, reasons: reasons.map(x => x.kind), needs_human: !ownerBot },
  )
  return { ownerBot, note }
}
