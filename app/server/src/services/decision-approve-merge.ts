/**
 * Decision inbox Phase 3/3 (obj 904839), Operator's Dec 20 principle C: approving a
 * merge decision in Needs you MERGES the PR. Before this, the answer went to the
 * bot's chat with "Nothing has run yet. Type merge in X's chat", so the owner had
 * to approve and then say it again.
 *
 * When `settings.decision_approve_merge_enabled` is on (default OFF), a person
 * signed in to the web app (never an agent key) who is an install admin or an
 * admin of the card's workspace answers a decision on a card with a PR, and the
 * chosen option names a merge:
 *   - sync (`planApprovedMerge`): the card and PR pass the grant-merge prechecks
 *     (has a PR, not reserved, not a Strategy / project / money path / production
 *     fix, in review, AI review passed). A refusal = outcome `merge_refused`, the
 *     reason stated, nothing merged;
 *   - async (`runApprovedMerge`): `mergeUnderGrant` re-checks EVERYTHING live at
 *     approval time: PR open, no hold label, the AI pass is for the current head
 *     (a changed PR is refused and re-reviewed), strict CI green, CLEAN only (a
 *     conflict is refused), squash pinned to the checked head, never `--admin`.
 *     The decision's outcome becomes `merged` or `merge_refused` with the reason.
 *
 * NEVER a deploy: an `approved_merge` row in decision_policy_audit is written
 * BEFORE the merge, so the merged-PR webhook's `decideMergeAutoDeploy` skips the
 * auto-deploy (`isQuietPolicyMerge`). Production deploys stay with a person.
 * Switch off = the old paths, unchanged (`to_chat`, or the card restart).
 */
import type Database from 'better-sqlite3'
import { DENY_CHOICE, OWN_ANSWER_CHOICE, optionChatActions, optionFor, type DecisionView } from '@operationkit/shared'
import { readSettingTrimmed } from '../lib/settings.js'
import { loadReservedPrs, mergeUnderGrant, precheckGrantMerge, type GrantMergeCard, type GrantMergeDeps, type GrantMergeOk, type Refusal } from './grant-merge.js'
import { repoFromPrUrl } from './ci-green-gate-run.js'
import { isWorkspaceAdmin } from './decision-routing.js'
import { setPolicyAuditOutcome, writePolicyAudit } from './decision-policy-audit.js'

export const APPROVE_MERGE_SETTING = 'decision_approve_merge_enabled'
export const APPROVE_MERGE_ENV = 'CC_DECISION_APPROVE_MERGE'

/** Default OFF: only '1' / 'on' / 'true'. Env `CC_DECISION_APPROVE_MERGE` wins. */
export function approveMergeEnabled(db: Database.Database): boolean {
  const on = (v: string | null | undefined) => ['1', 'on', 'true'].includes((v ?? '').trim().toLowerCase())
  const env = process.env[APPROVE_MERGE_ENV]
  if (env != null && env.trim() !== '') return on(env)
  try {
    return on(readSettingTrimmed(db, APPROVE_MERGE_SETTING))
  } catch {
    return false
  }
}

/** Does the chosen option ask for a merge? (Deny and an own answer never do.) */
export function choiceNamesMerge(decision: Pick<DecisionView, 'briefing' | 'chosen'>): boolean {
  if (!decision.chosen || decision.chosen === DENY_CHOICE || decision.chosen === OWN_ANSWER_CHOICE) return false
  return optionChatActions(optionFor(decision.briefing, decision.chosen)).includes('merge')
}

type CardRow = GrantMergeCard & { ai_review_verdict: string | null; ai_review_head_sha: string | null; origin: string | null }

export type ApprovedMergePlan =
  | { kind: 'start'; card: CardRow; repo: string; prNumber: number; auditId: number | null }
  | { kind: 'refused'; message: string; prNumber: number | null }

/**
 * Should this answer merge the PR? Null = no (switch off, not a merge option, an
 * agent key, not an admin, no card or no PR): the old paths apply unchanged.
 */
export function planApprovedMerge(
  db: Database.Database,
  decision: DecisionView,
  p: { userId: number | null | undefined; viaKey: boolean },
  reserved = loadReservedPrs(),
): ApprovedMergePlan | null {
  if (!approveMergeEnabled(db)) return null
  if (p.viaKey || p.userId == null) return null
  if (decision.objective_id == null || !choiceNamesMerge(decision)) return null
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(p.userId) as { id: number; role: string } | undefined
  if (!user || !isWorkspaceAdmin(db, user, decision.workspace)) return null
  const card = db.prepare(
    `SELECT id, title, description, status, type, workspace, project, pr_url, pr_number, is_strategy, ai_review_verdict, ai_review_head_sha, origin
       FROM objectives WHERE id = ?`,
  ).get(decision.objective_id) as CardRow | undefined
  if (!card || card.pr_number == null || Number(card.pr_number) <= 0) return null
  const prNumber = Number(card.pr_number)
  const pre = precheckGrantMerge(card, reserved)
  if (pre) return { kind: 'refused', message: plain(pre.error), prNumber }
  const repo = repoFromPrUrl(card.pr_url)
  if (!repo) return { kind: 'refused', message: `card #${card.id} has no GitHub PR link to merge`, prNumber }
  // Marked BEFORE the merge: a merge that lands must never auto-deploy.
  const auditId = writePolicyAudit(db, {
    workspace: decision.workspace,
    decisionId: decision.id,
    objectiveId: card.id,
    loopId: decision.loop_id ?? null,
    agentSlug: decision.agent_slug ?? null,
    action: 'approved_merge',
    mode: 'live',
    kind: null,
    category: 'merge_pr',
    ownerUserId: p.userId,
    question: decision.briefing.question,
    text: `Approved in Needs you by user ${p.userId}; the server merges PR #${prNumber}.`,
    outcome: 'merging',
    repo,
    prNumber,
  })
  if (auditId == null) return { kind: 'refused', message: 'the merge could not be recorded first, so it was not started', prNumber }
  return { kind: 'start', card, repo, prNumber, auditId }
}

/** Grant-merge refusals end in "Nothing was merged…"; the outcome line says that already. */
function plain(error: string): string {
  return error
    .replace(/\s*Nothing was merged[^.]*\.?/gi, '')
    .replace(/\s*The card was not closed\.?/gi, '')
    .replace(/\.\s*$/, '')
    .trim()
}

export type ApprovedMergeResult = { kind: 'merged'; result: GrantMergeOk } | { kind: 'refused'; message: string }

/** Run the merge with every live check. Never throws; the audit row ends merged / refused. */
export async function runApprovedMerge(
  db: Database.Database,
  plan: Extract<ApprovedMergePlan, { kind: 'start' }>,
  p: { userId: number },
  deps: { merge?: (card: GrantMergeCard, deps: GrantMergeDeps) => Promise<GrantMergeOk | Refusal> } & Pick<GrantMergeDeps, 'exec' | 'onStaleReview'> = {},
): Promise<ApprovedMergeResult> {
  let r: GrantMergeOk | Refusal
  try {
    r = await (deps.merge ?? mergeUnderGrant)(plan.card, { exec: deps.exec, onStaleReview: deps.onStaleReview, auth: { grantorUserId: p.userId, workspace: plan.card.workspace } })
  } catch (err) {
    r = { ok: false, status: 502, code: 'merge_failed', error: `the merge check failed (${err instanceof Error ? err.message : String(err)})` }
  }
  if (!r.ok) {
    const message = plain(r.error)
    if (plan.auditId != null) setPolicyAuditOutcome(db, plan.auditId, 'refused', `Not merged: ${message}`)
    return { kind: 'refused', message }
  }
  if (plan.auditId != null) setPolicyAuditOutcome(db, plan.auditId, 'merged', r.alreadyMerged ? `PR #${r.prNumber} was already merged on GitHub.` : `Merged PR #${r.prNumber} at ${r.headSha.slice(0, 12)} (${r.ci}). PR only, not deployed.`)
  return { kind: 'merged', result: r }
}

/** obj 904839: approved merges started from Needs you (tests await them). */
export const approvedMergeTasks: Array<Promise<unknown>> = []

/**
 * Start the merge and, when it settles, write the outcome on the decision and a
 * line on the card; a merged PR's card closes through the merged-PR path. Never throws.
 */
export function startApprovedMerge(
  db: Database.Database,
  decision: DecisionView,
  plan: Extract<ApprovedMergePlan, { kind: 'start' }>,
  userId: number,
  deps: Parameters<typeof runApprovedMerge>[3] & { closeCard?: (repo: string, prNumber: number, objectiveId: number) => void } = {},
): Promise<ApprovedMergeResult> {
  const task = (async () => {
    const res = await runApprovedMerge(db, plan, { userId }, deps)
    try {
      const { decisionOutcomeText } = await import('@operationkit/shared')
      const { setOutcome } = await import('./decisions.js')
      const { noteDecisionsChanged } = await import('./decision-live.js')
      const outcome = res.kind === 'merged' ? 'merged' : 'merge_refused'
      const text = decisionOutcomeText({
        objectiveId: decision.objective_id,
        loopId: decision.loop_id ?? null,
        briefing: decision.briefing,
        chosen: decision.chosen as string,
        outcome,
        error: res.kind === 'refused' ? res.message : null,
        note: decision.decision_note,
        pr: plan.prNumber,
      })
      setOutcome(db, decision.id, outcome, text)
      try {
        db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES (?, ?, ?, 'decision', ?, ?, ?)`)
          .run(plan.card.project || 'operationkit', plan.card.workspace ?? null, plan.card.id, text.slice(0, 200), `Decision #${decision.id}, PR #${plan.prNumber} (${plan.repo})`, JSON.stringify({ kind: 'decision_approved_merge', outcome, decision_id: decision.id, audit_id: plan.auditId }))
      } catch { /* a record, not a gate */ }
      try { noteDecisionsChanged(db, [decision.id]) } catch { /* best effort */ }
      if (res.kind === 'merged') {
        if (deps.closeCard) deps.closeCard(plan.repo, plan.prNumber, plan.card.id)
        else {
          const m = await import('./merged-pr-close.js')
          await m.closeCardsForMergedPr({ repo: plan.repo, prNumber: plan.prNumber })
        }
      }
    } catch (err) {
      console.warn(`[decision-approve-merge] decision #${decision.id}: could not record the merge outcome:`, err instanceof Error ? err.message : String(err))
    }
    return res
  })()
  approvedMergeTasks.push(task)
  if (approvedMergeTasks.length > 20) approvedMergeTasks.splice(0, approvedMergeTasks.length - 20)
  return task
}
