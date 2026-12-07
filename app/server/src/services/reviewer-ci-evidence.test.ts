/**
 * obj 902428 — green required CI at the graded commit is test evidence; nothing
 * else is. Pure judge + the GitHub read (fake `gh`).
 */
import { describe, it, expect } from 'vitest'
import { judgeCiTestEvidence, readCiTestEvidence } from './reviewer-ci-evidence.js'
import type { RequiredChecks, RollupEntry } from './ci-green-gate-decide.js'

const SHA = 'a08751ad3c0ffee1234567890abcdef012345678'
const OTHER = 'b1234567890abcdef1234567890abcdef1234567'
const REQUIRED: RequiredChecks = { contexts: ['gate'], source: 'ruleset' }
const run = (name: string, conclusion = 'SUCCESS', status = 'COMPLETED'): RollupEntry =>
  ({ __typename: 'CheckRun', name, status, conclusion })
const GREEN: RollupEntry[] = [run('gate'), run('unit'), run('typecheck'), run('build')]

const judge = (over: Partial<Parameters<typeof judgeCiTestEvidence>[0]> = {}) =>
  judgeCiTestEvidence({ reviewedSha: SHA, headSha: SHA, required: REQUIRED, rollup: GREEN, ...over })

describe('judgeCiTestEvidence', () => {
  it('accepts every required check green at the exact graded commit', () => {
    const r = judge()
    expect(r.accepted).toBe(true)
    expect(r.summary).toContain('required CI green at the graded commit a08751ad3c0f')
    expect(r.summary).toContain('gate')
  })

  it('accepts an abbreviated recorded SHA of the same commit', () => {
    expect(judge({ reviewedSha: SHA.slice(0, 8) }).accepted).toBe(true)
  })

  it('refuses CI for a different commit (head moved since the review)', () => {
    const r = judge({ headSha: OTHER })
    expect(r.accepted).toBe(false)
    expect(r.summary).toMatch(/PR head \(b1234567890a\) is not the graded commit \(a08751ad3c0f\)/)
  })

  it('refuses when the review recorded no commit', () => {
    expect(judge({ reviewedSha: null }).accepted).toBe(false)
    expect(judge({ reviewedSha: 'not-a-sha' }).accepted).toBe(false)
  })

  it('refuses a red required check', () => {
    const r = judge({ rollup: [run('gate', 'FAILURE'), run('unit')] })
    expect(r.accepted).toBe(false)
    expect(r.summary).toContain('gate: failure')
  })

  it('refuses a pending required check', () => {
    const r = judge({ rollup: [run('gate', '', 'IN_PROGRESS'), run('unit')] })
    expect(r.accepted).toBe(false)
    expect(r.summary).toContain('gate: pending')
  })

  it('refuses a SKIPPED required check (skipped is not green)', () => {
    const r = judge({ rollup: [run('gate', 'SKIPPED'), run('unit')] })
    expect(r.accepted).toBe(false)
    expect(r.summary).toContain('gate: skipped/neutral')
  })

  it('refuses a required check with no run, and a re-run whose earlier attempt failed', () => {
    expect(judge({ rollup: [run('unit')] }).summary).toContain('gate: no run')
    expect(judge({ rollup: [run('gate'), run('gate', 'FAILURE')] }).accepted).toBe(false)
  })

  it('refuses any other red or still-running check on the PR', () => {
    expect(judge({ rollup: [run('gate'), run('codeql', 'FAILURE')] }).summary).toContain('red')
    expect(judge({ rollup: [run('gate'), run('lint', '', 'QUEUED')] }).summary).toContain('still running')
  })

  it('refuses when the required set is unreadable or empty', () => {
    expect(judge({ required: { contexts: [], source: 'unknown', error: '403' } }).summary).toContain('could not be read (403)')
    expect(judge({ required: { contexts: [], source: 'none' } }).summary).toContain('no required checks')
  })
})

describe('readCiTestEvidence', () => {
  const card = { id: 1, pr_url: 'https://github.com/acme-co/widget-app/pull/1053', pr_number: 1053, ai_review_head_sha: SHA }
  const fakeGh = (head: string, rollup: RollupEntry[]) => async (_file: string, args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify({ number: 1053, url: card.pr_url, headRefOid: head, baseRefName: 'main', statusCheckRollup: rollup })
    }
    if (args[0] === 'api' && String(args[1]).includes('/rules/branches/')) {
      return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
    }
    throw new Error(`unexpected gh ${args.join(' ')}`)
  }

  it('reads the PR + required checks and accepts green CI at the graded head', async () => {
    const r = await readCiTestEvidence(card, fakeGh(SHA, GREEN))
    expect(r.accepted).toBe(true)
  })

  it('refuses when GitHub now reports a different head', async () => {
    expect((await readCiTestEvidence(card, fakeGh(OTHER, GREEN))).accepted).toBe(false)
  })

  it('never throws: an unreadable GitHub is not evidence', async () => {
    const r = await readCiTestEvidence(card, async () => { throw new Error('HTTP 502\nmore') })
    expect(r).toEqual({ accepted: false, summary: 'CI not accepted as test evidence: GitHub could not be read (HTTP 502)' })
  })

  it('a card with no GitHub PR is not evidence', async () => {
    const r = await readCiTestEvidence({ ...card, pr_url: null, pr_number: null }, fakeGh(SHA, GREEN))
    expect(r.accepted).toBe(false)
  })
})
