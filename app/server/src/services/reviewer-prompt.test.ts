import { describe, it, expect } from 'vitest'
import { buildReviewerPrompt } from './session-manager.js'

// obj 900803: test-agent mode needs a configured preview host (no built-in domain).
process.env.CC_PREVIEW_DOMAIN = process.env.CC_PREVIEW_DOMAIN || 'preview.example.test'
process.env.HARNESS_REPO = process.env.HARNESS_REPO || 'your-org/operationkit'
import type { Objective } from '@operationkit/shared'

// Minimal objective fixture — buildReviewerPrompt only reads a handful of
// fields, so we cast a partial through unknown rather than build the full row.
function makeObjective(overrides: Partial<Objective> = {}): Objective {
  return {
    id: 42,
    workspace: 'operator',
    type: 'feature',
    title: 'Test objective',
    description: 'do the thing',
    completion_goal: 'the thing is done',
    approved_plan: 'Plan: implement the thing.',
    ai_review_iteration: 2,
    acceptance_criteria: '[{"id":"x","criterion":"x","type":"functional","method":"api"}]',
    ...overrides,
  } as unknown as Objective
}

describe('buildReviewerPrompt — adversarial framing (QW3)', () => {
  const prompt = buildReviewerPrompt(makeObjective(), ['app/server/src/foo.ts'], null)

  it('(a) instructs the reviewer to assume the work is broken until proven otherwise', () => {
    expect(prompt).toMatch(/assume the work is broken/i)
    expect(prompt).toMatch(/burden of proof is on the deliverable/i)
    // It is explicitly NOT a "second optimist" / friendly second reviewer.
    expect(prompt).toMatch(/adversarial/i)
    expect(prompt).toMatch(/NOT a second pair of friendly eyes/i)
  })

  it('(b) defaults to a fail verdict under any uncertainty or missing evidence', () => {
    expect(prompt).toMatch(/default to a `fail` verdict|DEFAULT to a `fail`/i)
    expect(prompt).toMatch(/under any uncertainty/i)
    expect(prompt).toMatch(/absence of evidence is a fail/i)
    // Verdict semantics section reinforces fail-as-default.
    expect(prompt).toMatch(/default is fail — pass must be earned/i)
  })

  it('(c) requires a concrete artifact per acceptance criterion (prose alone = fail)', () => {
    expect(prompt).toMatch(/concrete artifact/i)
    expect(prompt).toMatch(/quoted command output/i)
    expect(prompt).toMatch(/file:line/i)
    expect(prompt).toMatch(/screenshot path/i)
    expect(prompt).toMatch(/api response/i)
    // A prose claim with no artifact must fail.
    expect(prompt).toMatch(/prose claim with no artifact behind it = fail/i)
  })

  it('(d) keeps the reviewer read-only-barred (must not run/modify code)', () => {
    expect(prompt).toMatch(/MAY NOT call Edit, Write, NotebookEdit/)
    expect(prompt).toMatch(/Read-only operations only/i)
    expect(prompt).toMatch(/Do NOT modify code/i)
  })

  it('asks for one verification pass (no repo tour / extra sub-agents)', () => {
    expect(prompt).toMatch(/one verification pass/i)
    expect(prompt).toMatch(/do not spawn sub-agents/i)
  })

  it('does not put backend-only PRs into test-agent / Playwright mode', () => {
    const p = buildReviewerPrompt(
      makeObjective({
        pr_number: 404,
        pr_url: 'https://github.com/your-org/operationkit/pull/404',
      } as Partial<Objective>),
      ['app/server/src/lib/host-disk.ts'],
      null,
    )
    expect(p).toMatch(/backend-only change/i)
    expect(p).not.toMatch(/TEST-AGENT MODE/)
  })

  it('keeps test-agent mode for UI PRs', () => {
    const p = buildReviewerPrompt(
      makeObjective({
        pr_number: 404,
        pr_url: 'https://github.com/your-org/operationkit/pull/404',
      } as Partial<Objective>),
      ['app/client/src/components/KanbanBoard.tsx'],
      null,
    )
    expect(p).toMatch(/TEST-AGENT MODE/)
  })

  it('tells test-agent mode to distinguish infra-down from an app error and cap probes', () => {
    const p = buildReviewerPrompt(
      makeObjective({
        pr_number: 404,
        pr_url: 'https://github.com/your-org/operationkit/pull/404',
      } as Partial<Objective>),
      ['app/client/src/components/KanbanBoard.tsx'],
      null,
    )
    expect(p).toMatch(/PREVIEW UNREACHABLE/)
    expect(p).toMatch(/PREVIEW-INFRA-UNREACHABLE:/)
    expect(p).toMatch(/probe at most 3 times/i)
    expect(p).toMatch(/not the PR's fault|NOT the PR's fault/i)
  })

  it('first-pass (iteration 1, no locked rubric) is still adversarial', () => {
    const firstPass = buildReviewerPrompt(
      makeObjective({ ai_review_iteration: 1, acceptance_criteria: undefined }),
      [],
      null
    )
    expect(firstPass).toMatch(/assume the work is broken/i)
    expect(firstPass).toMatch(/DEFAULT to a `fail`/i)
    expect(firstPass).toMatch(/concrete artifact/i)
  })
})

// obj 901769 — the reviewer half of the touched-area health pass is rendered for
// cards with a linked repo only, next to the touched-file list.
describe('buildReviewerPrompt — touched-area health check (obj 901769)', () => {
  it('is present for a card with a linked repo', () => {
    const p = buildReviewerPrompt(makeObjective({ project: 'operationkit' } as Partial<Objective>), ['app/server/src/foo.ts'], null)
    expect(p).toContain('## Touched-area health pass — check the cleanup')
    expect(p).toContain('[PASS|FAIL] touched-area-health')
    expect(p).toContain('Do NOT fail a card for doing NO cleanup.')
    expect(p.indexOf('## Files touched by the worker session')).toBeLessThan(p.indexOf('## Touched-area health pass'))
  })

  it('is absent for a card with no linked repo', () => {
    const p = buildReviewerPrompt(makeObjective({ project: null } as Partial<Objective>), ['notes.md'], null)
    expect(p).not.toContain('Touched-area health pass')
  })
})

// obj 901973 — a reviewer that could not run a method returns blocked, never pass.
describe('buildReviewerPrompt — could not check = blocked (obj 901973)', () => {
  it('tells the reviewer to emit blocked with an UNVERIFIED: line and never draft ARTIFACT.md', () => {
    const p = buildReviewerPrompt(makeObjective(), ['app/server/src/foo.ts'], null)
    expect(p).toContain('Could not check = blocked, never pass.')
    expect(p).toContain('UNVERIFIED: <what could not run or was missing>')
    expect(p).toContain('never write or draft ARTIFACT.md yourself')
  })

  // obj 902235: a reviewer quoted this rule (with a literal blocked verdict tag)
  // inside its findings, and the last-tag parser then read its pass as blocked.
  // The rule must name the verdict in words, not carry a quotable tag.
  it('states the rule without a literal verdict tag a reviewer could quote into its findings', () => {
    const p = buildReviewerPrompt(makeObjective(), ['app/server/src/foo.ts'], null)
    const rule = p.split('\n').find(l => l.includes('Could not check = blocked, never pass.')) ?? ''
    expect(rule).toContain('set the verdict to blocked')
    expect(rule).not.toMatch(/<\/?verdict>/)
  })

  // obj 902428: tests-only gaps may keep the pass; the server checks same-commit CI.
  it('allows a pass whose only gap is tests, backed by green required CI at the graded commit', () => {
    const p = buildReviewerPrompt(makeObjective(), ['app/server/src/foo.ts'], null)
    const rule = p.split('\n').find(l => l.includes('Could not check = blocked, never pass.')) ?? ''
    expect(rule).toContain('the ONLY gap is that tests / typecheck / build of a PR could not run here')
    expect(rule).toContain('every required CI check is green at the exact commit you graded')
  })
})

// obj 902428: the reviewer is told where the locked test runners are, and that
// green CI at the graded commit is the fallback evidence. Off = no block at all.
describe('buildReviewerPrompt — test tooling (obj 902428)', () => {
  const obj = makeObjective({ pr_url: 'https://github.com/acme-co/widget-app/pull/1053', branch_name: 'cc/obj-902416-x' } as Partial<Objective>)
  it('with test tooling: names $CC_REVIEW_CHECKOUT and the installer, before "Your task", and forbids a bare npx runner', () => {
    const p = buildReviewerPrompt(obj, ['app/server/src/foo.ts'], null, false, 'off', true)
    const block = p.indexOf("## Test tooling: install the repo's locked runners BEFORE you run any test")
    expect(block).toBeGreaterThan(-1)
    expect(block).toBeLessThan(p.indexOf('## Your task'))
    expect(p).toContain('$CC_REVIEW_CHECKOUT')
    expect(p).toContain('bash "$CC_REVIEWER_TEST_TOOLING"')
    expect(p).toMatch(/NEVER a bare `npx vitest`/)
  })
  it('without it (the default): the prompt has no test-tooling block', () => {
    const p = buildReviewerPrompt(obj, ['app/server/src/foo.ts'], null, false, 'off')
    expect(p).not.toContain('CC_REVIEWER_TEST_TOOLING')
    expect(p).not.toContain('## Test tooling')
  })
})
