/**
 * obj 902256 — `POST /api/objectives/:id/request-review`: ask for a fresh AI
 * review of a card that sits in `review` with a pull request, without re-running
 * the work. The public (agent-surface) door to `requestAiReview`, the same
 * service behind `POST /api/internal/ai-review/request` and the Full access chat
 * tool `card_request_review` (obj 901457). The Shared connector's MCP tool
 * `request_ai_review` wraps this route, so a bot needs neither a Full access chat
 * nor the internal route (which refuses a jailed card worker).
 *
 * Eligible: no verdict yet, OR a verdict stored for an older commit (the PR head
 * moved since `ai_review_head_sha`, obj 901455). A verdict for the PR's current
 * head is refused `same_head`, so a re-request never starts a second review of
 * the same commit. An agent key is held to the poller's review cap
 * (`AI_REVIEW_ITERATION_CAP`), exactly like the bot chat tool; a person is not.
 *
 * obj 902852: three cases are no longer dead ends (services/ai-review-backfill.ts):
 * a card with no pull request, a fail kept over a partial pass, and a review that
 * could not run its checks. The last two may be reviewed again on the same commit
 * (an agent key at most `RECHECK_REQUEST_CAP` times per card). The answer carries
 * `recheck` saying which. Each only starts a real reviewer; none of them passes
 * a card.
 *
 * Body: `{ dry_run?: boolean }`. Scope: `board:start` (it spawns
 * a reviewer session) — see middleware/agent-key-guard.ts.
 */
import type { Router } from 'express'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import type { AuthRequest } from '../middleware/auth.js'
import { requestAiReview, RECHECK_REQUEST_CAP, RECHECK_REASONS, type RequestReviewDeps } from '../services/ai-review-backfill.js'
import { AI_REVIEW_ITERATION_CAP } from '../services/poller-decisions.js'
import { sessionCapReached, SESSION_CAP_ERROR } from '../lib/session-cap.js'
import { broadcast } from '../ws/index.js'
import { defaultAiReviewDeps } from '../services/ai-review-service.js'
import { mapObjective, requireOwnership } from '../services/objectives-helpers.js'

/** What each refusal means, in words a bot can pass on as is. */
export const REQUEST_REVIEW_REASONS: Record<string, string> = {
  not_found: 'the card does not exist',
  deleted: 'the card is deleted',
  not_in_review: 'the card is not in review',
  has_verdict: 'it already has a review verdict and there is no record of which commit that review read',
  same_head: 'its review verdict is already for the pull request\'s current commit',
  head_unreadable: 'it has a review verdict and the pull request\'s current commit could not be read',
  pr_not_open: 'its pull request is not open',
  delegator: 'it is a delegator card',
  strategy: 'it is a Strategy',
  routine: 'it is a scheduled-task run',
  skip_ai_review: 'AI review is switched off for it',
  iteration_cap: `it has used its ${AI_REVIEW_ITERATION_CAP} AI review rounds; its owner bot gives its own independent review or sends the findings back to the worker (not a question for a person)`,
  recheck_cap: `it has used its ${RECHECK_REQUEST_CAP} repeat reviews of the same commit; another one needs a person`,
  spawn_failed: 'the reviewer did not start',
  raced: 'the card moved while the reviewer started',
  session_cap: 'the session cap is full; try again when a slot frees',
}

function statusFor(code: string): number {
  if (code === 'not_found' || code === 'deleted') return 404
  if (code === 'session_cap') return 409
  if (code === 'spawn_failed') return 502
  return 409
}

export function registerObjectiveRequestReviewRoutes(
  router: Router,
  deps: () => RequestReviewDeps = defaultAiReviewDeps,
): void {
  router.post('/:id/request-review', async (req: AuthRequest, res) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: 'id must be a positive integer' }); return }
    const db = getDb()
    const card = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
    if (!card || (card as { deleted_at?: string | null }).deleted_at) { res.status(404).json({ error: 'Objective not found' }); return }
    const own = requireOwnership(req, card)
    if (own) { res.status(403).json({ error: own }); return }

    const body = (req.body ?? {}) as { dry_run?: unknown }
    const dryRun = body.dry_run === true
    if (!dryRun && sessionCapReached(db)) {
      res.status(409).json({ ok: false, id, code: 'session_cap', error: `No review was started for card #${id}: ${REQUEST_REVIEW_REASONS.session_cap}.`, detail: SESSION_CAP_ERROR })
      return
    }
    const isKey = !!req.agentKey
    const requestedBy = isKey ? `agent-key:${req.agentKey!.label}` : `user:${req.user?.username ?? req.user?.id ?? 'unknown'}`
    const r = await requestAiReview(db, id, deps(), {
      dryRun,
      requestedBy,
      ...(isKey ? { maxIteration: AI_REVIEW_ITERATION_CAP } : {}),
    })
    if (!r.ok) {
      const reason = REQUEST_REVIEW_REASONS[r.code] ?? r.code
      res.status(statusFor(r.code)).json({
        ok: false, id, code: r.code,
        error: `No review was started for card #${id}: ${reason}${r.detail ? ` (${r.detail})` : ''}.`,
        ...(r.detail ? { detail: r.detail } : {}),
      })
      return
    }
    if (!dryRun) {
      const updated = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
      if (updated) broadcast({ type: 'objective_updated', payload: mapObjective(updated) })
    }
    res.json({
      ok: true,
      id,
      dry_run: r.dry_run,
      status: r.dry_run ? card.status : 'ai_review',
      review_round: r.iteration,
      ...(isKey ? { review_cap: AI_REVIEW_ITERATION_CAP } : {}),
      ...(r.stale_verdict ? { replaced_stale_verdict: r.stale_verdict } : {}),
      ...(r.recheck ? { recheck: { ...r.recheck, why: RECHECK_REASONS[r.recheck.kind] } } : {}),
    })
  })
}
