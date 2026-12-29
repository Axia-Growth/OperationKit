/**
 * Decision inbox Phase 2/3 (obj 904838), Operator's Dec 20 principle B: a safe pull
 * request is merged quietly instead of becoming a Needs you card.
 *
 * "Should we merge PR #N?" on a card whose PR is safe is not a direction call.
 * When `settings.decision_auto_merge_safe_enabled` is on, `planRaise` settles
 * such an ask as `auto_merge_safe_pr` (stored withdrawn, with the reason) and
 * the server merges the PR through `mergeUnderGrant` — the guarded merge every
 * bot merge already uses — so EVERY wall still applies at merge time:
 *   - sync, at raise time (`quietMergeCandidate`): the ask is a plain merge ask
 *     (no money / legal / deploy / destructive / sign-in / direction words), the
 *     card is in review with a PR, not reserved (645 …), not a Strategy, not a
 *     project, not money path, not a production-issue fix, the AI review PASSED
 *     and recorded the commit it read;
 *   - async, at merge time (`runQuietMerge`): no migration / schema / rebuild /
 *     workflow file in the PR (real risk), then `mergeUnderGrant`: PR open, no
 *     hold label, the pass is for the current head, strict CI green, CLEAN only,
 *     squash pinned to the checked head (`--match-head-commit`), never `--admin`.
 * Any refusal = the ask is raised to a person as a normal decision, with the
 * reason, and the audit row says `escalated`.
 *
 * PR only: a quiet merge never deploys. The merged-PR webhook reads the audit
 * row (`isQuietPolicyMerge`) and skips auto-deploy (merge-deploy-gate.ts).
 *
 * Switch: '1' on, 'shadow' logs what it would have merged (no merge, the ask is
 * raised as today), anything else (no row) OFF. Env `CC_DECISION_AUTO_MERGE_SAFE` wins.
 */
import type Database from 'better-sqlite3'
import { askableKind, isMergeWithoutReviewAsk, type DecisionBriefing } from '@operationkit/shared'
import { loadReservedPrs, mergeUnderGrant, precheckGrantMerge, type GrantMergeCard, type GrantMergeDeps } from './grant-merge.js'
import { isSha } from './review-head.js'
import { repoFromPrUrl } from './ci-green-gate-run.js'
import { resolveMergeGithubAuth } from './grant-merge-github-auth.js'
import { migrationPaths } from '../lib/migration-paths.js'
import { briefingText, isDirectionCall, policyModeOf, type PolicyMode } from './decision-context-filter.js'
import { setPolicyAuditOutcome } from './decision-policy-audit.js'
import type { ExecFn } from './ci-green-gate-decide.js'

export const AUTO_MERGE_SAFE_SETTING = 'decision_auto_merge_safe_enabled'
export const AUTO_MERGE_SAFE_ENV = 'CC_DECISION_AUTO_MERGE_SAFE'

export function autoMergeSafeMode(db: Database.Database): PolicyMode {
  return policyModeOf(db, AUTO_MERGE_SAFE_SETTING, AUTO_MERGE_SAFE_ENV)
}

const MERGE_WORD = /\b(?:merge|merging|squash[- ]merge|land)\b/i

/** A plain "merge this PR?" ask (not "merge without a verified review", which is a real call). */
export function isMergeAsk(b: Pick<DecisionBriefing, 'question'>): boolean {
  return MERGE_WORD.test(b.question ?? '') && !isMergeWithoutReviewAsk(b)
}

export type QuietMergeCandidate =
  | { ok: true; card: GrantMergeCard; repo: string; prNumber: number }
  | { ok: false; reason: string }

type CardRow = GrantMergeCard & { ai_review_verdict: string | null; ai_review_head_sha: string | null; origin: string | null }

/**
 * May this ask be settled by a quiet merge? Reads only; no GitHub call. The live
 * checks (CI, mergeability, head) run in `runQuietMerge`.
 */
export function quietMergeCandidate(
  db: Database.Database,
  input: { objectiveId: number | null; briefing: DecisionBriefing; secretRequest?: boolean },
  reserved = loadReservedPrs(),
): QuietMergeCandidate {
  const b = input.briefing
  if (input.objectiveId == null) return { ok: false, reason: 'not about a card' }
  if (!isMergeAsk(b)) return { ok: false, reason: 'not a merge ask' }
  if (input.secretRequest) return { ok: false, reason: 'carries a secret form' }
  const kind = askableKind(b)
  if (kind) return { ok: false, reason: `the ask names a ${kind} call` }
  if (isDirectionCall(briefingText(b))) return { ok: false, reason: 'the ask names a direction call' }
  let card: CardRow | undefined
  try {
    card = db.prepare(
      `SELECT id, title, description, status, type, workspace, project, pr_url, pr_number, is_strategy, ai_review_verdict, ai_review_head_sha, origin
         FROM objectives WHERE id = ?`,
    ).get(input.objectiveId) as CardRow | undefined
  } catch {
    return { ok: false, reason: 'the card could not be read' }
  }
  if (!card) return { ok: false, reason: 'card not found' }
  const pre = precheckGrantMerge(card, reserved)
  if (pre) return { ok: false, reason: pre.code }
  if (!isSha(card.ai_review_head_sha ?? '')) return { ok: false, reason: 'the AI review did not record which commit it passed' }
  const repo = repoFromPrUrl(card.pr_url)
  if (!repo) return { ok: false, reason: 'no GitHub PR link' }
  return { ok: true, card, repo, prNumber: Number(card.pr_number) }
}

/** Files that make a merge a real-risk change (escalate, never merge quietly). */
export function riskyPaths(files: readonly string[]): string[] {
  const out = new Set<string>(migrationPaths(files))
  for (const f of files) {
    const p = String(f || '').replace(/^\.?\//, '')
    const base = p.split('/').pop() || ''
    if (/(^|\/)\.github\//.test(p)) out.add(p)
    else if (/^Dockerfile(\..+)?$/i.test(base) || /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/i.test(base)) out.add(p)
    else if (['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json'].includes(base)) out.add(p)
    else if (/(^|\/)(install|config\/caddy)\//.test(p) || /^CODEOWNERS$/.test(base)) out.add(p)
  }
  return [...out]
}

export type QuietMergeOutcome =
  | { outcome: 'merged'; text: string }
  | { outcome: 'escalated'; reason: string; text: string; decisionId: number | null }

export interface QuietMergeDeps {
  exec?: ExecFn
  merge?: (card: GrantMergeCard, deps: GrantMergeDeps) => ReturnType<typeof mergeUnderGrant>
  /** Raise the ask to a person (default: `raiseDecision` with the gate skipped). */
  escalate?: (reason: string) => number | null
  /** Close the card after the merge (default: the merged-PR close path). */
  closeCard?: (repo: string, prNumber: number) => void
}

function cardLine(db: Database.Database, objectiveId: number, workspace: string, title: string, detail: string, meta: Record<string, unknown>): void {
  try {
    const project = (db.prepare('SELECT project FROM objectives WHERE id = ?').get(objectiveId) as { project: string | null } | undefined)?.project || 'operationkit'
    db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES (?, ?, ?, 'decision', ?, ?, ?)`)
      .run(project, workspace || null, objectiveId, title.slice(0, 200), detail.slice(0, 1000), JSON.stringify(meta))
  } catch (err) {
    console.warn('[decision-quiet-merge] could not write the card line:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Merge the PR quietly, or raise the ask to a person. Never throws. The audit
 * row (`auditId`) ends `merged` or `escalated`.
 */
export async function runQuietMerge(
  db: Database.Database,
  p: { auditId: number | null; candidate: Extract<QuietMergeCandidate, { ok: true }>; decisionId: number },
  deps: QuietMergeDeps = {},
): Promise<QuietMergeOutcome> {
  const { card, repo, prNumber } = p.candidate
  const escalate = (reason: string): QuietMergeOutcome => {
    let decisionId: number | null = null
    try {
      decisionId = deps.escalate ? deps.escalate(reason) : null
    } catch (err) {
      console.warn(`[decision-quiet-merge] card #${card.id}: could not raise the merge ask:`, err instanceof Error ? err.message : String(err))
    }
    const text = `Not merged quietly: ${reason}. The merge ask was raised to a person${decisionId ? ` as decision #${decisionId}` : ''}.`
    if (p.auditId != null) setPolicyAuditOutcome(db, p.auditId, 'escalated', text, decisionId)
    cardLine(db, card.id, card.workspace ?? '', text, `PR #${prNumber} (${repo})`, { kind: 'decision_quiet_merge', outcome: 'escalated', decision_id: p.decisionId, audit_id: p.auditId })
    return { outcome: 'escalated', reason, text, decisionId }
  }
  try {
    let exec = deps.exec
    if (!exec) {
      const auth = resolveMergeGithubAuth({ workspace: card.workspace })
      if (!auth) return escalate('the server has no GitHub credential for merges')
      exec = auth.exec
    }
    // Real risk: a migration, a rebuild path, a workflow or install file.
    let files: string[]
    try {
      const raw = await exec('gh', ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'files'])
      const j = JSON.parse(raw) as { files?: Array<{ path?: string }> }
      if (!Array.isArray(j.files)) return escalate('the PR\'s file list could not be read')
      files = j.files.map(f => String(f?.path ?? '')).filter(Boolean)
    } catch (err) {
      return escalate(`the PR's file list could not be read (${err instanceof Error ? err.message : String(err)})`)
    }
    const risky = riskyPaths(files)
    if (risky.length) return escalate(`the PR changes ${risky.slice(0, 3).join(', ')}${risky.length > 3 ? ` and ${risky.length - 3} more` : ''} (a migration, rebuild, workflow or install change)`)
    const result = await (deps.merge ?? mergeUnderGrant)(card, { exec })
    if (!result.ok) return escalate(result.error.replace(/\s*Nothing was merged.*$/i, '').replace(/\s*The card was not closed\.?$/i, ''))
    const text = result.alreadyMerged
      ? `PR #${prNumber} was already merged on GitHub; the card closes through the merged-PR flow.`
      : `Merged quietly: PR #${prNumber} (${repo}) squash-merged at ${result.headSha.slice(0, 12)} (${result.ci}). PR only, not deployed.`
    if (p.auditId != null) setPolicyAuditOutcome(db, p.auditId, 'merged', text)
    cardLine(db, card.id, card.workspace ?? '', text, `Decision #${p.decisionId} was handled without asking.`, { kind: 'decision_quiet_merge', outcome: 'merged', decision_id: p.decisionId, audit_id: p.auditId })
    try {
      deps.closeCard?.(repo, prNumber)
    } catch (err) {
      console.warn(`[decision-quiet-merge] card #${card.id}: close after merge failed:`, err instanceof Error ? err.message : String(err))
    }
    return { outcome: 'merged', text }
  } catch (err) {
    return escalate(`the merge check failed (${err instanceof Error ? err.message : String(err)})`)
  }
}
