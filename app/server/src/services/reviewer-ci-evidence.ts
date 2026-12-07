/**
 * obj 902428 — green CI at the graded commit is test evidence for an AI review.
 *
 * #902416: the reviewer passed all six criteria citing the CI logs at the graded
 * head, then could not run vitest in its own sandbox (npx fetched a floating
 * vitest@5.1.2 instead of the repo's locked one). #901973 turned that pass into
 * `blocked` / `reviewer-unverifiable` and it landed in Needs you. A tooling
 * hiccup in the reviewer sandbox is not a reason to stop a card whose required
 * CI already ran those tests on that exact commit.
 *
 * `judgeCiTestEvidence` (pure) accepts CI only when ALL of these hold:
 *   - the review recorded the commit it read (`ai_review_head_sha`), and the PR
 *     head is still that commit (a moved head = CI for a different commit);
 *   - the branch's required checks could be read and there is at least one;
 *   - every required check has a run on the PR, and every run of it finished
 *     `success` (skipped / neutral / pending / cancelled / failed do not count);
 *   - no check on the PR is red or still running.
 * Anything else is "not accepted" with the reason, and the caller keeps the
 * #901973 block. `readCiTestEvidence` does the GitHub reads; it never throws.
 */
import type { Objective } from '@operationkit/shared'
import {
  evaluateCiGate, normaliseRollup, isHarnessOwnStatus, DEFAULT_CONFIG,
  type ExecFn, type RequiredChecks, type RollupEntry,
} from './ci-green-gate-decide.js'
import { fetchPrCheckState, fetchRequiredChecks } from './ci-green-gate-github.js'
import { repoFromPrUrl } from './ci-green-gate-run.js'
import { isSha, sameSha } from './review-head.js'
import type { CiTestEvidence } from './reviewer-unverifiable.js'

function short(sha: string | null | undefined): string {
  return (sha ?? '').trim().slice(0, 12) || 'unknown'
}

export interface CiTestEvidenceInput {
  /** The commit the review graded (`objectives.ai_review_head_sha`). */
  reviewedSha: string | null | undefined
  /** The PR head GitHub reports now. */
  headSha: string | null | undefined
  required: RequiredChecks
  rollup: RollupEntry[] | null | undefined
}

export function judgeCiTestEvidence(input: CiTestEvidenceInput): CiTestEvidence {
  const no = (why: string): CiTestEvidence => ({ accepted: false, summary: `CI not accepted as test evidence: ${why}` })
  if (!isSha(input.reviewedSha)) return no('the review did not record which commit it graded')
  if (!sameSha(input.reviewedSha, input.headSha)) {
    return no(`the PR head (${short(input.headSha)}) is not the graded commit (${short(input.reviewedSha)})`)
  }
  if (input.required.source === 'unknown') {
    return no(`the required checks could not be read (${input.required.error ?? 'unknown error'})`)
  }
  const required = input.required.contexts.filter(c => !isHarnessOwnStatus(c))
  if (required.length === 0) return no('the base branch has no required checks')

  const checks = normaliseRollup(input.rollup).filter(c => !isHarnessOwnStatus(c.name))
  const notGreen: string[] = []
  for (const name of required) {
    const runs = checks.filter(c => c.name.trim().toLowerCase() === name.trim().toLowerCase())
    if (runs.length === 0) notGreen.push(`${name}: no run`)
    else {
      const bad = runs.find(c => c.state !== 'success')
      if (bad) notGreen.push(`${name}: ${bad.state === 'neutral' ? 'skipped/neutral' : bad.state}`)
    }
  }
  if (notGreen.length) return no(`required check(s) not green at ${short(input.reviewedSha)}: ${notGreen.join(', ')}`)

  const gate = evaluateCiGate({ requiredChecks: input.required, rollup: input.rollup, holdCount: 0, waitedMinutes: 0, mode: 'enforce', config: DEFAULT_CONFIG })
  if (gate.action !== 'allow') return no(gate.reason)
  const red = checks.filter(c => c.state === 'failure' || c.state === 'cancelled').map(c => c.name)
  if (red.length) return no(`check(s) red at ${short(input.reviewedSha)}: ${red.join(', ')}`)
  const pending = checks.filter(c => c.state === 'pending').map(c => c.name)
  if (pending.length) return no(`check(s) still running at ${short(input.reviewedSha)}: ${pending.join(', ')}`)

  return {
    accepted: true,
    summary: `required CI green at the graded commit ${short(input.reviewedSha)} (${required.join(', ')}; ${checks.length} check(s), none red or pending)`,
  }
}

type EvidenceCard = Pick<Objective, 'id' | 'pr_url' | 'pr_number'> & { ai_review_head_sha?: string | null }

/** Reads the PR's head + checks and the base branch's required set, then judges. Never throws. */
export async function readCiTestEvidence(card: EvidenceCard, exec: ExecFn): Promise<CiTestEvidence> {
  const repo = repoFromPrUrl(card.pr_url)
  const n = card.pr_number != null ? Number(card.pr_number) : Number(/\/pull\/(\d+)/.exec(card.pr_url ?? '')?.[1])
  if (!repo || !Number.isInteger(n) || n <= 0) {
    return { accepted: false, summary: 'CI not accepted as test evidence: the card has no GitHub PR' }
  }
  try {
    const pr = await fetchPrCheckState(repo, n, exec)
    const required = await fetchRequiredChecks(repo, pr.baseRef, exec)
    return judgeCiTestEvidence({ reviewedSha: card.ai_review_head_sha, headSha: pr.headSha, required, rollup: pr.rollup })
  } catch (err) {
    return { accepted: false, summary: `CI not accepted as test evidence: GitHub could not be read (${((err as Error).message ?? '').split('\n')[0].slice(0, 160)})` }
  }
}
