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
 *     bot for an independent review. A card with no owner bot stays Unassigned
 *     for the bots to route; it is never given to a person.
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
  + 'read the pull request diff and run the tests, then move the card on or reopen it with the fixes. '
  + 'Do not hand it to a person for this.'

export type UnverifiableNext =
  | { action: 'retry' }
  | { action: 'handoff'; cause: 'retry_spent' | 'retry_failed' }

/** Pure: retry once, unless the review being judged IS that one retry. */
export function decideUnverifiableNext(input: { isRetryResult: boolean }): UnverifiableNext {
  return input.isRetryResult ? { action: 'handoff', cause: 'retry_spent' } : { action: 'retry' }
}

/** Was this reviewer session started by the automatic unverifiable retry? */
export function isUnverifiableRetrySession(db: Database.Database, objectiveId: number, reviewerSessionId: string | null | undefined): boolean {
  if (!reviewerSessionId) return false
  try {
    return !!db.prepare(
      `SELECT 1 FROM activity_log
        WHERE objective_id = ? AND session_id = ? AND json_extract(metadata, '$.kind') = ?
        LIMIT 1`,
    ).get(objectiveId, reviewerSessionId, UNVERIFIABLE_RETRY_KIND)
  } catch {
    return false
  }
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
 * Start the one automatic re-review. The card stays in `ai_review` with a new
 * reviewer session; the worker is not touched. Conditional on the card still
 * being on the reviewer that just ended, so a person who moved it meanwhile
 * wins and the stray reviewer is stopped.
 */
export async function retryUnverifiableReview(
  db: Database.Database,
  obj: Objective,
  reasons: UnverifiableReason[],
  deps: RetryDeps,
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
  const kinds = reasons.map(x => x.kind)
  logActivity(
    db, obj, reviewerSessionId,
    'AI review retried: the reviewer could not check the work',
    `The AI reviewer passed but could not check the work (${kinds.join(', ')}). One automatic re-review started (iteration ${iteration}); the work session was not re-run.`,
    { kind: UNVERIFIABLE_RETRY_KIND, first_session_id: firstSession, reasons: kinds, iteration },
  )
  return { ok: true, reviewerSessionId, iteration }
}

/** The note stored at the top of the card's review findings on handoff. */
export function handoffFindingsNote(ownerLabel: string | null, cause: 'retry_spent' | 'retry_failed', retryDetail?: string): string {
  const who = ownerLabel ? `its owner bot, ${ownerLabel},` : 'the bots in this workspace (no owner bot)'
  const how = cause === 'retry_spent'
    ? 'The automatic re-review could not check the work either.'
    : `The automatic re-review did not start${retryDetail ? ` (${retryDetail})` : ''}.`
  return `> Handed back to ${who} for an independent review — not to a person. ${how}\n> ${INDEPENDENT_REVIEW_ASK}`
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
    ownerBot ? `Independent review requested from ${ownerBot}` : 'Independent review requested from the workspace bots',
    note.replace(/^> /gm, ''),
    { kind: UNVERIFIABLE_HANDOFF_KIND, owner_bot: ownerBot, cause, reasons: reasons.map(x => x.kind), needs_human: false },
  )
  return { ownerBot, note }
}
