/**
 * AI Review iteration history + acceptance-criteria lock endpoints.
 *
 * Split into two routers:
 * - `reviewsRouter` — workspace-scoped auth (`/api/objectives/:id/reviews`).
 *   Lists `objective_reviews` rows for the SessionViewer "AI Review" tab.
 * - `internalReviewsRouter` — localhost-only, no auth (a JAILED reviewer passes with its own
 *   `X-CC-Session-Token`, for its own card only — `withSandboxCardGuard`, obj 901195). Mounted under
 *   `/api/internal/reviews/:id/criteria`. Used by the reviewer subagent to:
 *     • POST iteration-1 acceptance criteria (locked into
 *       `objectives.acceptance_criteria`).
 *     • GET the locked rubric on iterations 2-3.
 *
 * The internal-only POST is idempotent: if `acceptance_criteria` is already
 * set we return 409 with the existing payload rather than overwriting — this
 * is the lock that lets us trust the rubric across iterations. Two exceptions (obj 901972):
 * a placeholder / near-empty rubric is refused outright, and a card gets exactly ONE re-lock
 * (a stored placeholder replaced, or `relock: true` + `reason`), audited in activity_log.
 */
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { checkObjectiveAccess } from '../lib/objective-access.js'
import { rubricForChangedFiles, isBackendOnlyChange } from '../services/design-context.js'
import {
  resolveFilesTouched,
  realGhExec,
  type FilesTouchedObjective,
} from '../services/files-touched.js'
import { listObjectivePRs } from '../services/objective-prs.js'
import { getIntelForObjective } from '../services/session-intel-pipeline.js'
import type {
  AcceptanceCriterion,
  AcceptanceCriterionResult,
  AIReviewMode,
  AIReviewVerdict,
  ObjectiveReview,
} from '@operationkit/shared'
import { isLocalhost } from '../lib/is-localhost.js'
import { withSandboxCardGuard, sandboxCallerOf } from '../lib/card-session-scope.js'
import {
  describeRubricProblems,
  ensureReviewRubric,
  MAX_RUBRIC_RELOCKS,
  parseLockedCriteria,
  recordRubricRelock,
  rubricQuality,
} from '../services/review-rubric.js'

interface RelockRow {
  id: number
  title: string | null
  description: string | null
  completion_goal: string | null
  acceptance_criteria: string | null
  acceptance_criteria_relocks: number | null
}

interface ObjectiveReviewRow {
  id: number
  objective_id: number
  iteration: number
  reviewer_session_id: string
  mode: AIReviewMode
  verdict: AIReviewVerdict
  criteria_results: string
  screenshot_paths: string
  feature_brief: string
  markdown_body: string
  cost_usd: number
  duration_ms: number
  created_at: string
}

function mapReview(r: ObjectiveReviewRow): ObjectiveReview {
  let criteria_results: AcceptanceCriterionResult[] = []
  let screenshot_paths: string[] = []
  try { criteria_results = JSON.parse(r.criteria_results || '[]') } catch {}
  try { screenshot_paths = JSON.parse(r.screenshot_paths || '[]') } catch {}
  return {
    id: r.id,
    objective_id: r.objective_id,
    iteration: r.iteration,
    reviewer_session_id: r.reviewer_session_id,
    mode: r.mode,
    verdict: r.verdict,
    criteria_results,
    screenshot_paths,
    feature_brief: r.feature_brief ?? '',
    markdown_body: r.markdown_body,
    cost_usd: r.cost_usd,
    duration_ms: r.duration_ms,
    created_at: r.created_at,
  }
}

// ─── Workspace-scoped (authenticated) routes ────────────────────────────────

export const reviewsRouter = Router()
reviewsRouter.use(requireAuth)

// GET /api/objectives/:id/reviews — list all iteration rows for an objective.
// Members must have access to the objective's workspace; admins always pass.
reviewsRouter.get('/:id/reviews', (req: AuthRequest, res) => {
  const db = getDb()
  const obj = db
    .prepare('SELECT id, workspace FROM objectives WHERE id = ?')
    .get(req.params.id) as { id: number; workspace: string } | undefined
  if (!obj) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const user = req.user!
  if (user.role !== 'admin' && !userHasWorkspace(user.id, obj.workspace)) {
    res.status(403).json({ error: `No access to workspace '${obj.workspace}'` })
    return
  }

  const rows = db
    .prepare(
      'SELECT * FROM objective_reviews WHERE objective_id = ? ORDER BY iteration ASC'
    )
    .all(obj.id) as ObjectiveReviewRow[]
  res.json(rows.map(mapReview))
})

// GET /api/objectives/:id/prs — full per-objective PR log (obj 2300), newest-first.
// Same workspace-scoped access check as /reviews. Feeds the "Pull Requests" section
// in the SessionViewer detail drawer.
reviewsRouter.get('/:id/prs', (req: AuthRequest, res) => {
  const db = getDb()
  const obj = db
    .prepare('SELECT id, workspace FROM objectives WHERE id = ?')
    .get(req.params.id) as { id: number; workspace: string } | undefined
  if (!obj) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const user = req.user!
  if (user.role !== 'admin' && !userHasWorkspace(user.id, obj.workspace)) {
    res.status(403).json({ error: `No access to workspace '${obj.workspace}'` })
    return
  }
  res.json(listObjectivePRs(obj.id))
})

// GET /api/objectives/:id/intel — per-session intelligence rows (newest-first).
// Backs the SessionViewer "skills / sub-agents invoked" surface (obj-2387).
// Intel exposes session summaries, blockers and file ops, so it takes the
// owner-level check (checkObjectiveAccess), not just workspace membership.
reviewsRouter.get('/:id/intel', (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' })
    return
  }
  if (!getDb().prepare('SELECT 1 FROM objectives WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const err = checkObjectiveAccess(req, id)
  if (err) {
    res.status(err.status).json({ error: err.error })
    return
  }
  res.json(getIntelForObjective(id))
})

// ─── Localhost-only (no auth) routes ────────────────────────────────────────

export const internalReviewsRouter = Router()

// POST /api/internal/reviews/:id/criteria
// Body: { criteria: AcceptanceCriterion[], relock?: true, reason?: string }
// Locks the rubric onto the objective. If already set, 409 + existing payload.
// obj 901972: a placeholder / near-empty rubric is refused (400 + `problems`). A card gets ONE
// re-lock: a stored placeholder may be replaced by a real rubric, or a real-looking one with
// `relock: true` + `reason`. After that, 409 as before.
// Reviewer-only (issue #166): every session of a card holds its CC_SESSION_TOKEN,
// so without this check a worker could lock a rubric of its own choosing and the
// real reviewer would get the 409 and grade against the worker's bar. A caller
// with no session token (server-side localhost) is unchanged.
internalReviewsRouter.post('/:id/criteria', withSandboxCardGuard((req, res) => {
  if (!isLocalhost(req)) {
    res.status(403).json({ error: 'Internal API: localhost only' })
    return
  }
  const caller = sandboxCallerOf(res)
  if (caller && caller.kind !== 'reviewer') {
    res.status(403).json({ error: 'Only the AI reviewer may lock the rubric', code: 'not_reviewer' })
    return
  }
  const body = req.body as { criteria?: unknown; relock?: unknown; reason?: unknown }
  const criteria = body?.criteria
  if (!Array.isArray(criteria)) {
    res.status(400).json({ error: 'criteria must be an array' })
    return
  }
  // Light shape validation — every criterion needs id/criterion/type/method.
  for (const c of criteria as Array<Record<string, unknown>>) {
    if (
      !c ||
      typeof c.id !== 'string' ||
      typeof c.criterion !== 'string' ||
      !['functional', 'visual', 'data'].includes(String(c.type)) ||
      !['browser', 'api', 'doc', 'static'].includes(String(c.method))
    ) {
      res.status(400).json({
        error: 'each criterion needs {id, criterion, type:functional|visual|data, method:browser|api|doc|static}',
      })
      return
    }
  }

  const relockAsked = body?.relock === true
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''

  const db = getDb()
  const row = db
    .prepare(
      `SELECT id, title, description, completion_goal, acceptance_criteria, acceptance_criteria_relocks
         FROM objectives WHERE id = ?`,
    )
    .get(req.params.id) as RelockRow | undefined
  if (!row) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const existing = parseLockedCriteria(row.acceptance_criteria)
  const existingQuality = existing.length > 0 ? rubricQuality(existing, row) : null
  const relocksUsed = Number(row.acceptance_criteria_relocks ?? 0)
  const relockAvailable = relocksUsed < MAX_RUBRIC_RELOCKS

  // A stored empty/unparseable value is NOT a lock (obj 901460), and neither is a stored
  // placeholder (obj 901972): both may be replaced. Replacing a stored rubric is a RE-LOCK.
  const isRelock = existing.length > 0
  if (existingQuality?.ok && !relockAsked) {
    // Already locked — return existing payload so the reviewer can proceed.
    res.status(409).json({ error: 'criteria already locked', criteria: existing, relock_available: relockAvailable })
    return
  }
  if (isRelock && !relockAvailable) {
    res.status(409).json({
      error: 'criteria already locked and this card\'s one re-lock is used',
      criteria: existing,
      relock_available: false,
      ...(existingQuality && !existingQuality.ok ? { rubric_problems: existingQuality.problems } : {}),
    })
    return
  }
  if (isRelock && existingQuality?.ok && !reason) {
    // Swapping a real-looking rubric is the card's only re-lock: say why, so it is auditable.
    res.status(400).json({ error: 'a re-lock of a real rubric needs a reason (why the locked rubric is wrong for this card)' })
    return
  }

  if (criteria.length === 0) {
    // An empty rubric is not a lock — it would make every later GET answer "nothing to grade".
    res.status(400).json({ error: 'criteria must contain at least one criterion' })
    return
  }

  // obj 901972: never lock a placeholder ("test1: simple test") or near-empty bar.
  const quality = rubricQuality(criteria as AcceptanceCriterion[], row)
  if (!quality.ok) {
    res.status(400).json({
      error: 'placeholder or near-empty rubric refused: write real, checkable criteria taken from the card',
      problems: quality.problems,
      detail: describeRubricProblems(quality.problems),
    })
    return
  }

  const json = JSON.stringify(criteria)
  if (isRelock) {
    const upd = db.prepare(
      `UPDATE objectives SET acceptance_criteria = ?, acceptance_criteria_relocks = COALESCE(acceptance_criteria_relocks, 0) + 1,
              updated_at = datetime('now')
        WHERE id = ? AND COALESCE(acceptance_criteria_relocks, 0) < ? AND acceptance_criteria IS ?`,
    ).run(json, row.id, MAX_RUBRIC_RELOCKS, row.acceptance_criteria)
    if (upd.changes === 0) {
      const now = db.prepare('SELECT acceptance_criteria FROM objectives WHERE id = ?').get(row.id) as { acceptance_criteria: string | null }
      res.status(409).json({ error: 'the rubric changed while re-locking; read it again', criteria: parseLockedCriteria(now?.acceptance_criteria), relock_available: false })
      return
    }
    recordRubricRelock(db, row.id, {
      previous: existing,
      next: criteria as AcceptanceCriterion[],
      reason: existingQuality?.ok
        ? reason
        : `Locked rubric was a placeholder (${describeRubricProblems(existingQuality?.problems ?? [])})${reason ? `: ${reason}` : ''}`,
      by: 'reviewer',
    })
    res.status(201).json({ ok: true, criteria, relocked: true, relock_available: false })
    return
  }

  const upd = db.prepare(
    `UPDATE objectives SET acceptance_criteria = ?, updated_at = datetime('now')
      WHERE id = ? AND (acceptance_criteria IS NULL OR TRIM(acceptance_criteria) IN ('', '[]', 'null') OR acceptance_criteria IS ?)`,
  ).run(json, row.id, row.acceptance_criteria)
  if (upd.changes === 0) {
    // A concurrent reviewer locked first — theirs is the lock.
    const now = db.prepare('SELECT acceptance_criteria FROM objectives WHERE id = ?').get(row.id) as { acceptance_criteria: string | null }
    res.status(409).json({ error: 'criteria already locked', criteria: parseLockedCriteria(now?.acceptance_criteria), relock_available: relockAvailable })
    return
  }

  res.status(201).json({ ok: true, criteria, relocked: false, relock_available: relockAvailable })
}))

// GET /api/internal/reviews/:id/criteria — return locked rubric (or null).
//
// Per-PR UI gate (obj 1453): when the worker's change touches NO client/UI file, the
// visual / ds-* criteria the auto-append baked in (keyed on project, not changed files)
// are unsatisfiable — there is no screen to render against — and the adversarial reviewer
// caps out at 3/3 with a permanent FAIL on e.g. ds-a11y-contrast. So we strip those
// criteria here (the one place the reviewer fetches its bar) and substitute a backend
// correctness bar if nothing functional remains. An EMPTY/unknown file list ⇒ no strip ⇒
// the full ds-* rubric still applies (no regression on genuine UI PRs).
//
// The file list comes from session_intel and falls back to the PR DIFF when intel is
// empty (obj 705254 → resolveFilesTouched). Intel alone was not enough: it is written by
// the async extraction pipeline after a session ends, so it is legitimately empty while a
// session is live, before extraction runs, and permanently if extraction failed — and
// every one of those cases failed OPEN into "grade the browser rubric anyway". That is how
// pure-backend workers got hard-failed on ds-a11y-contrast / qa-smoke for deliverables
// with no UI in them at all. The diff is ground truth and cannot be empty for a real PR.
internalReviewsRouter.get('/:id/criteria', withSandboxCardGuard(async (req, res) => {
  if (!isLocalhost(req)) {
    res.status(403).json({ error: 'Internal API: localhost only' })
    return
  }
  const db = getDb()
  const row = db
    .prepare(
      'SELECT id, session_id, pr_url, pr_number, project FROM objectives WHERE id = ?',
    )
    .get(req.params.id) as FilesTouchedObjective | undefined
  if (!row) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  // No locked rubric (never posted, or stored empty) ⇒ derive one from the card's own
  // title / description / completion goal and lock it, or say plainly why not (obj 901460).
  // A bare `{criteria: null}` used to send the reviewer to a no-verdict `blocked` (#901330).
  const rubric = ensureReviewRubric(db, String(req.params.id))
  if (!rubric || !rubric.criteria) {
    res.json({ criteria: null, rubric_source: 'none', reason: rubric?.reason ?? 'objective not found' })
    return
  }
  const criteria: AcceptanceCriterion[] = rubric.criteria

  const { files: filesTouched, source } = await resolveFilesTouched(db, row, { ghExec: realGhExec })

  const { criteria: effective, stripped } = rubricForChangedFiles(criteria, filesTouched)
  if (stripped) {
    console.log(
      `[reviews] obj ${req.params.id}: backend-only PR (${filesTouched.length} files via ` +
      `${source}, no UI) — stripped ${criteria.length - effective.length} visual/ds-* ` +
      `criteria from review rubric`,
    )
  }
  res.json({
    criteria: effective,
    backend_only: isBackendOnlyChange(filesTouched),
    files_touched_source: source,
    rubric_source: rubric.source,
  })
}))
