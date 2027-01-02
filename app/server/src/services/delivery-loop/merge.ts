/**
 * Delivery loop: review → guarded squash-merge, per card (obj 902598).
 *
 * Which cards: status `review`, board AI verdict `pass`, in an enabled
 * workspace, with an open PR on the private repo (`delivery_loop_repo`,
 * default your-org/operationkit) against `main`. The public repo is
 * never acted on.
 *
 * Before ANY GitHub call: a structured merge hold (`objectives.merge_hold`,
 * obj 904725, loop L-47 — "PR only" in a card's title/description has NO
 * effect; only this column does), the shared grant-merge precheck (no PR,
 * reserved PR 645 + `grant_merge_reserved_prs`, Strategy, not in review, money
 * path, production issue, project card, verdict not pass) and the loop's own
 * exclusions (`delivery_loop_excluded_prs`, seeded 645 / 961 / public 176 / 179).
 * While the hold is on, the loop also best-effort adds the GitHub `hold` label
 * to the card's PR (once it has one), so a merge from any OTHER path is caught
 * by the existing label check too.
 *
 * Then, read live from GitHub (`decideLoopMerge`, pure):
 *  - MERGED → nothing (the merged-PR webhook closes the card); not OPEN, base
 *    not main, a hold label (lib/pr-hold.ts) or draft → refused;
 *  - the board AI pass must be for this code (or only update-branch merges
 *    since), else a fresh AI review is requested (review-head.ts, as grant-merge);
 *  - a stored independent FAIL for THIS head → refused until the head moves;
 *  - CI: pending waits; red / neutral / cancelled refuse; every non-skipped
 *    check must be `success` and the strict required-check rule must hold;
 *  - BEHIND → GitHub update-branch pinned to the head read, then wait: the new
 *    head needs green CI and its OWN independent review. Per repo only ONE PR
 *    at a time is brought up to date (obj 905436, `createUpdateLane`): the
 *    others stay `queued_behind`, untouched, until they reach the front;
 *  - only `CLEAN` merges (never HAS_HOOKS, never BLOCKED / UNSTABLE / DIRTY);
 *  - no stored review for this head → run it (review.ts) and decide again;
 *  - pass → `gh pr merge --squash --delete-branch --match-head-commit <reviewed sha>`.
 * Never `--admin`, never `--auto`, never a protection, ruleset or CodeQL change.
 *
 * A refusal posts ONE line on the card (activity_log, kind
 * `delivery_loop_refused`) per (PR, head, code), plus a `delivery_loop_audit`
 * row; waiting writes nothing.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { CiGreenResult, ReservedPr } from '../grant-merge.js'
import { ciGreenForMerge, loadReservedPrs, precheckGrantMerge, reservedPrMatch } from '../grant-merge.js'
import { isHarnessOwnStatus, normaliseRollup, type ExecFn, type RollupEntry } from '../ci-green-gate-decide.js'
import { fetchPrCheckState, fetchRequiredChecks } from '../ci-green-gate-github.js'
import { repoFromPrUrl } from '../ci-green-gate-run.js'
import { githubScopeErrorNeeds, resolveLoopGithubAuth, scopeMissingWhy, type LoopGithubSource } from './github-auth.js'
import { holdLabelOf } from '../../lib/pr-hold.js'
import { classifyHeadMove, isSha, requestReReviewForStalePass } from '../review-head.js'
import { mergeShaAfterMerge } from '../dev-ops/end-state.js'
import { updateBranch } from '../dev-ops/merge.js'
import { scrub } from '../dev-ops/audit.js'
import { getReview, reviewHead, reviewIsCurrent, reviewReason, readPrFiles, storeReviewError, type ReviewRow } from './review.js'
import { isPublicRepo, type DeliveryLoopSettings } from './settings.js'

export const DELIVERY_LOOP_REFUSED_KIND = 'delivery_loop_refused'
export const DELIVERY_LOOP_MERGED_KIND = 'delivery_loop_merged'

export type LoopCard = Objective & { ai_review_head_sha?: string | null; origin?: string | null }

// ── the pure decision ─────────────────────────────────────────────────────────

export interface LoopPrFacts {
  prState: string
  baseRef: string
  isDraft: boolean
  holdLabel: string | null
  mergeState: string
  headSha: string
  ci: CiGreenResult
  /** Non-harness checks whose state is not success / skipped (neutral, cancelled…). */
  notSuccess: string[]
  /** The stored independent review for THIS head, or null. */
  review: ReviewRow | null
  /** `reviewIsCurrent(review, now)`. */
  reviewCurrent: boolean
}

export type LoopDecision =
  | { action: 'nothing'; code: string; why: string }
  | { action: 'wait'; code: string; why: string }
  | { action: 'refuse'; code: string; why: string }
  | { action: 'update_branch'; code: 'behind'; why: string }
  | { action: 'review'; code: 'needs_review'; why: string }
  | { action: 'merge'; code: 'merge'; why: string; sha: string }

const SHA = /^[0-9a-f]{40}$/i

/** Strict "every non-skipped check is success": anything else is listed. Pure. */
export function checksNotSuccess(rollup: RollupEntry[] | null | undefined): string[] {
  return normaliseRollup(rollup)
    .filter(c => !isHarnessOwnStatus(c.name))
    .filter(c => c.state !== 'success' && !(c.state === 'neutral' && /skip/i.test(String(rawConclusion(rollup, c.name)))))
    .map(c => `${c.name} (${c.state})`)
}

function rawConclusion(rollup: RollupEntry[] | null | undefined, name: string): string {
  const e = (rollup ?? []).find(r => (r.name ?? r.context ?? '').trim() === name)
  return String((e as { conclusion?: string } | undefined)?.conclusion ?? '')
}

/** The loop's merge rule. Pure; every branch has a test. */
export function decideLoopMerge(f: LoopPrFacts): LoopDecision {
  const state = f.prState.toUpperCase()
  if (state === 'MERGED') return { action: 'nothing', code: 'already_merged', why: 'the PR is already merged' }
  if (state !== 'OPEN') return { action: 'refuse', code: 'pr_not_open', why: `the PR is ${state.toLowerCase() || 'not open'}` }
  if (f.baseRef !== 'main') return { action: 'refuse', code: 'base_not_main', why: `the PR targets ${f.baseRef || 'an unknown branch'}, not main` }
  if (f.isDraft) return { action: 'refuse', code: 'draft', why: 'the PR is a draft' }
  if (f.holdLabel) return { action: 'refuse', code: 'pr_on_hold', why: `the PR carries the "${f.holdLabel}" label` }
  if (!SHA.test(f.headSha)) return { action: 'refuse', code: 'head_sha_unreadable', why: 'GitHub did not return a readable head commit' }
  if (f.review && f.review.verdict === 'fail') return { action: 'refuse', code: 'review_failed', why: reviewReason(f.review) }
  if (!f.ci.green) {
    if (f.ci.pending) return { action: 'wait', code: 'ci_pending', why: f.ci.reason }
    return { action: 'refuse', code: 'ci_not_green', why: f.ci.reason }
  }
  if (f.notSuccess.length) return { action: 'refuse', code: 'ci_not_success', why: `not every check succeeded: ${f.notSuccess.join(', ')}` }
  const ms = f.mergeState.toUpperCase()
  if (ms === 'BEHIND') return { action: 'update_branch', code: 'behind', why: 'the branch is behind main' }
  if (ms === 'UNKNOWN' || ms === '') return { action: 'wait', code: 'merge_state_unknown', why: 'GitHub is still working out whether it merges cleanly' }
  if (ms !== 'CLEAN') return { action: 'refuse', code: 'not_clean', why: `GitHub says the PR is ${ms}, not CLEAN` }
  if (!f.review || !f.reviewCurrent) return { action: 'review', code: 'needs_review', why: 'no independent review of this head yet' }
  if (f.review.verdict === 'error') return { action: 'wait', code: 'review_error', why: reviewReason(f.review) }
  if (f.review.verdict !== 'pass' || f.review.head_sha.toLowerCase() !== f.headSha.toLowerCase()) {
    return { action: 'refuse', code: 'review_not_for_head', why: 'the independent review is not a pass for this head commit' }
  }
  return { action: 'merge', code: 'merge', why: 'independent review passed, CI green, CLEAN', sha: f.headSha }
}

// ── prechecks (no GitHub call) ────────────────────────────────────────────────

/** Excluded by the loop's own list or the reserved list. Pure. */
export function loopExclusion(card: Pick<Objective, 'pr_url' | 'pr_number'>, excluded: readonly ReservedPr[], reserved: readonly ReservedPr[]): string | null {
  const hit = reservedPrMatch(card, excluded) ?? reservedPrMatch(card, reserved)
  return hit ? `PR #${hit.number}${hit.repo ? ` (${hit.repo})` : ''} is excluded from the delivery loop` : null
}

export const MERGE_HOLD_CODE = 'merge_held'

export function precheckLoopCard(card: LoopCard, s: Pick<DeliveryLoopSettings, 'repo' | 'excluded' | 'workspaces'> & Partial<Pick<DeliveryLoopSettings, 'publicRepos'>>, reserved: readonly ReservedPr[]): { code: string; why: string } | null {
  // obj 904725 (loop L-47): a structured merge hold is checked BEFORE anything
  // else, and before any GitHub call — "PR only" in a card's title or
  // description has no effect here; only this column does.
  if (card.merge_hold) {
    return { code: MERGE_HOLD_CODE, why: 'the card carries a structured merge hold (merge_hold); the owner has not lifted it' }
  }
  const repo = repoFromPrUrl(card.pr_url) ?? ''
  if (!repo) return { code: 'no_pr', why: 'the card has no GitHub PR link' }
  if (isPublicRepo(repo, s.publicRepos ?? [])) return { code: 'public_repo', why: 'the delivery loop never merges the public repo' }
  if (!s.repo || repo.toLowerCase() !== s.repo.toLowerCase()) return { code: 'other_repo', why: `the PR is on ${repo}, not ${s.repo || 'the private repo'}` }
  if (!s.workspaces.includes(String(card.workspace ?? '').toLowerCase())) return { code: 'workspace_off', why: 'the delivery loop is not on for this workspace' }
  const ex = loopExclusion(card, s.excluded, reserved)
  if (ex) return { code: 'excluded_pr', why: ex }
  const pre = precheckGrantMerge(card, reserved)
  if (pre) return { code: pre.code, why: pre.error }
  return null
}

// ── one update-branch at a time, per repo (obj 905436, loop L-95) ─────────────

export const QUEUED_BEHIND_CODE = 'queued_behind'

/**
 * Every update-branch restarts the PR's gate (about an hour), and every merge
 * to main leaves every other open PR BEHIND again. So updating ALL behind PRs
 * on each tick buys nothing: only one of them can merge next, and the rest
 * are behind again the moment it does. The lane lets the sweep bring exactly
 * ONE PR per repo up to date: the next in line.
 *
 * Next in line (one sweep, cards in id order, oldest first):
 *  1. if the Dev bot's merge queue (`dev_ops_pending_merges`, dev-ops/merge.ts)
 *     has a waiting row for the repo, its head PR is next in line; the loop
 *     never updates a different PR, so the two paths cannot pick differently;
 *  2. otherwise the first card of the sweep that is still on its way to a
 *     merge: it merged or was updated this tick, or it is waiting (CI running
 *     on its head, its review pending, GitHub still working out the merge
 *     state). A card that was skipped or refused (hold label, merge_hold,
 *     reserved, failed review, red CI…) never takes the place, so it cannot
 *     block the PRs behind it.
 * Every other BEHIND PR gets `waiting / queued_behind` and NO GitHub write,
 * the same rule as `queued_behind` in dev-ops/merge.ts.
 *
 * The lane only ever withholds an update-branch call. It never updates or
 * merges anything itself, and it does not change which PRs may merge.
 */
export interface UpdateLane {
  /** May this PR be brought up to date now? `null` = yes; else why not (no GitHub call is made). */
  blocked(repo: string, prNumber: number): string | null
  /** Tell the lane what happened to a card this sweep (call for every card, in order). */
  note(r: Pick<LoopCardResult, 'outcome' | 'code' | 'repo' | 'pr_number'>): void
}

export function createUpdateLane(opts: { devQueueHead?: (repo: string) => number | null; closed?: string } = {}): UpdateLane {
  const holder = new Map<string, number>()
  return {
    blocked(repo, prNumber) {
      if (opts.closed) return opts.closed
      const devHead = opts.devQueueHead?.(repo) ?? null
      if (devHead != null && devHead !== prNumber) {
        return `PR #${devHead} is at the front of the merge queue for ${repo}; this branch is not updated until it is next in line`
      }
      const first = holder.get(repo.toLowerCase())
      if (first != null && first !== prNumber) {
        return `PR #${first} is next in line to merge on ${repo}; this branch is not updated (no new CI run) until it reaches the front`
      }
      return null
    },
    note(r) {
      if (!r.repo || !r.pr_number) return
      const k = r.repo.toLowerCase()
      if (holder.has(k)) return
      const onItsWay = r.outcome === 'merged' || r.outcome === 'updated' || r.outcome === 'reviewed'
        || (r.outcome === 'waiting' && r.code !== QUEUED_BEHIND_CODE)
      if (onItsWay) holder.set(k, r.pr_number)
    },
  }
}

// ── side effects ──────────────────────────────────────────────────────────────

export interface LoopNotes {
  /** One card line + audit row per (pr, head, code). Returns false when it was already said. */
  refuse(card: LoopCard, repo: string, prNumber: number, headSha: string, code: string, why: string): boolean
  merged(card: LoopCard, repo: string, prNumber: number, headSha: string, mergeSha: string | null): void
  audit(row: { action: string; outcome: string; code?: string; objective_id?: number | null; repo?: string; pr_number?: number; head_sha?: string; key?: string; detail?: string }): void
}

export interface LoopMergeDeps {
  db: Database.Database
  exec?: ExecFn
  now?: () => number
  notes: LoopNotes
  reserved?: readonly ReservedPr[]
  /** Test hook: the board re-review request (review-head.ts). */
  requestReReview?: typeof requestReReviewForStalePass
  /**
   * The admin the loop acts for (`loopOwnerPerson`). Their GitHub connection is
   * the credential when the server has no GitHub login of its own.
   */
  grantorUserId?: number | null
  /**
   * Told which GitHub access this card resolved to (source or the reason there
   * was none). Names and codes only: never a token.
   */
  onGithubAuth?: (r: { ok: true; source: LoopGithubSource } | { ok: false; code: string; why: string; needs?: string }) => void
  /**
   * obj 905436: the sweep's one-at-a-time rule for update-branch. Absent (a
   * direct call, tests) = no rule, as before.
   */
  updateLane?: UpdateLane
  /** Called when a merge landed (the deploy step picks it up). */
  onMerged?: (r: { repo: string; prNumber: number; headSha: string; mergeSha: string | null; cardId: number }) => void
}

export interface LoopCardResult {
  objective_id: number
  outcome: 'merged' | 'waiting' | 'refused' | 'skipped' | 'updated' | 'reviewed'
  code: string
  detail?: string
  repo?: string
  pr_number?: number
  head_sha?: string
}

interface GhPrView {
  state?: string
  mergeStateStatus?: string
  labels?: unknown
  isDraft?: boolean
  baseRefName?: string
  headRefOid?: string
}

async function readFacts(exec: ExecFn, db: Database.Database, repo: string, prNumber: number, now: number): Promise<LoopPrFacts> {
  const pr = await fetchPrCheckState(repo, prNumber, exec)
  const headSha = String(pr.headSha ?? '').trim().toLowerCase()
  const required = await fetchRequiredChecks(repo, pr.baseRef, exec)
  const raw = await exec('gh', ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'state,mergeStateStatus,labels,isDraft,baseRefName,headRefOid'])
  const j = JSON.parse(raw) as GhPrView
  const review = SHA.test(headSha) ? getReview(db, repo, prNumber, headSha) : null
  return {
    prState: String(j.state ?? ''),
    baseRef: String(j.baseRefName ?? pr.baseRef ?? ''),
    isDraft: j.isDraft === true,
    holdLabel: holdLabelOf(j.labels),
    mergeState: String(j.mergeStateStatus ?? ''),
    headSha,
    ci: ciGreenForMerge(required, pr.rollup),
    notSuccess: checksNotSuccess(pr.rollup),
    review,
    reviewCurrent: reviewIsCurrent(review, now),
  }
}

/**
 * obj 904725: ensure the PR carries the `hold` label while the card's merge
 * hold is on, so a merge from any OTHER path (grant-merge, standing merge,
 * Dev's merge tools, a person's own `gh pr merge`) is also caught by the
 * existing label check in `lib/pr-hold.ts`. Best-effort: a missing PR, no
 * resolvable GitHub access, or a failed `gh` call changes nothing and throws
 * so the caller can swallow it — it never blocks the card from skipping.
 */
async function ensureHoldLabel(card: LoopCard, deps: LoopMergeDeps): Promise<void> {
  const repo = repoFromPrUrl(card.pr_url)
  const prNumber = Number(card.pr_number)
  if (!repo || !Number.isFinite(prNumber) || prNumber <= 0) return
  let exec = deps.exec
  if (!exec) {
    const auth = await resolveLoopGithubAuth({ card, workspace: card.workspace, repo, grantorUserId: deps.grantorUserId ?? null })
    if (!auth.ok) return
    exec = auth.exec
  }
  const raw = await exec('gh', ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'labels'])
  const j = JSON.parse(raw) as { labels?: unknown }
  if (holdLabelOf(j.labels)) return // already carries a hold label
  await exec('gh', ['pr', 'edit', String(prNumber), '--repo', repo, '--add-label', 'hold'])
  deps.notes.audit({
    action: 'hold_label', outcome: 'done', objective_id: card.id, repo, pr_number: prNumber,
    detail: 'added the "hold" label because the card carries a structured merge hold (merge_hold)',
  })
}

/** One card through the loop. Never throws. */
export async function processLoopCard(card: LoopCard, s: DeliveryLoopSettings, deps: LoopMergeDeps): Promise<LoopCardResult> {
  const { db, notes } = deps
  const now = deps.now ?? Date.now
  const reserved = deps.reserved ?? loadReservedPrs()
  const prNumber = Number(card.pr_number)
  let headRead: string | undefined
  const out = (outcome: LoopCardResult['outcome'], code: string, detail?: string): LoopCardResult => ({
    objective_id: card.id, outcome, code, detail,
    repo: repoFromPrUrl(card.pr_url) ?? undefined,
    pr_number: Number.isFinite(prNumber) && prNumber > 0 ? prNumber : undefined,
    head_sha: headRead,
  })
  const pre = precheckLoopCard(card, s, reserved)
  if (pre) {
    // obj 904725: while the hold is on, best-effort cover a merge from ANY
    // other path too — add the GitHub `hold` label if the PR exists and does
    // not already carry one. Never blocks the skip: a failed label add is
    // logged and swallowed, the card still skips this tick either way.
    if (pre.code === MERGE_HOLD_CODE) await ensureHoldLabel(card, deps).catch(() => {})
    return out('skipped', pre.code, pre.why)
  }
  const repo = repoFromPrUrl(card.pr_url)!

  let exec = deps.exec
  if (!exec) {
    const auth = await resolveLoopGithubAuth({ card, workspace: card.workspace, repo, grantorUserId: deps.grantorUserId ?? null })
    if (!auth.ok) {
      deps.onGithubAuth?.({ ok: false, code: auth.code, why: auth.why, needs: auth.needs })
      return out('waiting', auth.code, auth.why)
    }
    deps.onGithubAuth?.({ ok: true, source: auth.source })
    exec = auth.exec
  }
  // GitHub took the credential but would not let it do this: say what is
  // missing (obj 902620) instead of a generic failure, and keep waiting so the
  // next tick succeeds once the admin reconnects with the right access.
  const scopeWait = (err: unknown): LoopCardResult | null => {
    const needs = githubScopeErrorNeeds((err as Error)?.message)
    if (!needs) return null
    const why = scopeMissingWhy(needs)
    deps.onGithubAuth?.({ ok: false, code: 'github_scope_missing', why, needs })
    return out('waiting', 'github_scope_missing', why)
  }

  for (let pass = 0; pass < 2; pass++) {
    let f: LoopPrFacts
    try {
      f = await readFacts(exec, db, repo, prNumber, now())
    } catch (err) {
      const sw = scopeWait(err)
      if (sw) return sw
      return out('waiting', 'pr_state_unreadable', scrub((err as Error).message, 300) ?? '')
    }
    headRead = f.headSha || undefined

    // The board's AI pass must be for this code (obj 901455 rule, reused).
    const reviewedSha = String(card.ai_review_head_sha ?? '').trim()
    if (isSha(reviewedSha) && isSha(f.headSha) && f.prState.toUpperCase() === 'OPEN') {
      let moved = false
      let reason = ''
      try {
        const m = await classifyHeadMove({ repo, reviewedSha, headSha: f.headSha, baseRef: f.baseRef, exec })
        moved = m.kind === 'moved'
        reason = m.kind === 'moved' ? m.reason : ''
      } catch (err) {
        moved = true
        reason = (err as Error).message
      }
      if (moved) {
        // obj 902616: re-run the board AI review on the new head straight away,
        // and say on the card whether it really started (a review that could not
        // start would otherwise leave the card parked with no verdict, silently).
        let started = ''
        try {
          const rr = await (deps.requestReReview ?? requestReReviewForStalePass)(db, card, { reviewedSha, headSha: f.headSha })
          started = rr.reviewerSessionId
            ? 'a fresh AI review of the new head has started'
            : rr.cleared
              ? `a fresh AI review was requested but did not start (${rr.detail ?? 'no reviewer'}); the card waits in review without a verdict`
              : `the card changed meanwhile (${rr.detail ?? 'no change made'})`
        } catch (err) {
          started = `a fresh AI review could not be requested (${scrub((err as Error).message, 200)})`
        }
        const why = `the board's AI review passed ${reviewedSha.slice(0, 12)} but the PR is now at ${f.headSha.slice(0, 12)} (${reason}); ${started}`
        notes.refuse(card, repo, prNumber, f.headSha, 'board_review_stale', why)
        return out('refused', 'board_review_stale', why)
      }
    }

    const d = decideLoopMerge(f)
    switch (d.action) {
      case 'nothing':
        return out('skipped', d.code, d.why)
      case 'wait':
        return out('waiting', d.code, d.why)
      case 'refuse':
        notes.refuse(card, repo, prNumber, f.headSha, d.code, d.why)
        return out('refused', d.code, d.why)
      case 'update_branch': {
        // obj 905436: only the next-in-line PR of a repo is brought up to date.
        const queued = deps.updateLane?.blocked(repo, prNumber) ?? null
        if (queued) return out('waiting', QUEUED_BEHIND_CODE, queued)
        try {
          await updateBranch(exec, repo, prNumber, f.headSha)
          notes.audit({ action: 'update_branch', outcome: 'done', code: 'behind', objective_id: card.id, repo, pr_number: prNumber, head_sha: f.headSha, detail: 'GitHub update-branch; the new head needs green CI and its own independent review' })
          return out('updated', 'behind', 'the branch was behind main with no conflicts: GitHub update-branch ran; the new head waits for green CI and its own independent review')
        } catch (err) {
          const sw = scopeWait(err)
          if (sw) return sw
          notes.refuse(card, repo, prNumber, f.headSha, 'update_branch_failed', `GitHub would not update the branch (${scrub((err as Error).message, 200)})`)
          return out('refused', 'update_branch_failed')
        }
      }
      case 'review': {
        if (pass > 0) return out('waiting', 'review_pending', 'the independent review of this head has not answered yet')
        try {
          const files = await readPrFiles(exec, repo, prNumber)
          // The files must be for the head we read: re-read the head after listing them.
          const again = await fetchPrCheckState(repo, prNumber, exec)
          if (String(again.headSha ?? '').toLowerCase() !== f.headSha) return out('waiting', 'head_moved', 'the PR head moved while its diff was read; the next tick reads it again')
          const row = await reviewHead(db, { repo, prNumber, headSha: f.headSha, title: card.title, objectiveId: card.id, workspace: card.workspace ?? null, files, model: s.reviewModel }, now())
          notes.audit({ action: 'review', outcome: row.verdict, code: row.guard_verdict === 'pass' ? 'model' : 'guard', objective_id: card.id, repo, pr_number: prNumber, head_sha: f.headSha, detail: reviewReason(row) })
        } catch (err) {
          const why = `the diff could not be read: ${(err as Error).message}`
          storeReviewError(db, { repo, prNumber, headSha: f.headSha, objectiveId: card.id, model: s.reviewModel }, why)
          return out('waiting', 'diff_unreadable', scrub(why, 300) ?? undefined)
        }
        continue // decide again with the stored verdict
      }
      case 'merge': {
        try {
          await exec('gh', ['pr', 'merge', String(prNumber), '--squash', '--delete-branch', '--repo', repo, '--match-head-commit', d.sha])
        } catch (err) {
          const sw = scopeWait(err)
          if (sw) return sw
          notes.refuse(card, repo, prNumber, d.sha, 'merge_failed', `GitHub refused the squash-merge (${scrub((err as Error).message, 200)})`)
          return out('refused', 'merge_failed')
        }
        const mergeSha = await mergeShaAfterMerge(exec, repo, prNumber)
        notes.merged(card, repo, prNumber, d.sha, mergeSha)
        deps.onMerged?.({ repo, prNumber, headSha: d.sha, mergeSha, cardId: card.id })
        return out('merged', 'merged', mergeSha ?? undefined)
      }
    }
  }
  return out('waiting', 'review_pending', 'the independent review of this head has not answered yet')
}
