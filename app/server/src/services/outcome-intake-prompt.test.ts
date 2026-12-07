/**
 * obj 901764 — a standing outcome rule ("before-and-after screenshots on every
 * PR") is a workspace preference, not a skill file. Every card in the workspace
 * gets it: the worker prompt states it as part of the definition of done and the
 * independent reviewer grades it. A rule already frozen into the card's
 * acceptance criteria (an intake card) is not repeated. No rules = the prompts
 * are exactly what they were before.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

process.env.JWT_SECRET = 'test-secret-outcome-intake-prompt-x'
const TMP_DB = path.join(os.tmpdir(), `cc-outcome-intake-prompt-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('./context-builder.js', () => ({ buildContext: () => '' }))

const { initDb, getDb } = await import('../db/index.js')
const { buildPrompt } = await import('./prompt-builder.js')
const { buildReviewerPrompt } = await import('./session-manager.js')
const {
  addRule, removeRule, standingRulesPromptLines, standingRuleLine, NO_RULE_REASON, STANDING_RULE_REASON_WORKER, STANDING_RULE_REASON_REVIEWER,
} = await import('./outcome-intake.js')

type Db = Parameters<typeof addRule>[0]
const db = () => getDb() as unknown as Db

const card = (over: Partial<Objective> = {}): Objective =>
  ({
    id: 999997, title: 'Add the export button', description: 'Build it.', status: 'working', agent_context: 'general', workspace: 'growth',
    project: null, category: 'build', parent_id: null, depth: 0, completion_goal: 'One open PR with CI green.', acceptance_criteria: null, approved_plan: null,
    ai_review_verdict: null, ai_review_findings: null, workflow_hint: null, type: 'task', effort: 'medium', model: 'default',
    delegate_mode: false, create_pr: false, has_blockers: false, session_count: 0, created_at: '2026-11-23T00:00:00Z', updated_at: '2026-11-23T00:00:00Z',
    ...over,
  }) as Objective

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
})

describe('standing outcome rules reach every card in the workspace', () => {
  it('adds nothing while the workspace has no rule', () => {
    expect(standingRulesPromptLines(db(), card(), 'worker')).toEqual([])
    expect(standingRulesPromptLines(db(), card(), 'reviewer')).toEqual([])
    expect(buildPrompt(card())).not.toContain('Standing outcome rules')
    expect(buildReviewerPrompt(card(), [], null)).not.toContain('Standing outcome rules')
  })

  it('states a rule to the worker after the acceptance criteria and to the reviewer as something to grade', () => {
    const r = addRule(db(), { workspace: 'growth', text: 'Before-and-after screenshots in the pull request', appliesTo: 'pr', userId: 1 })
    expect(r.ok).toBe(true)
    const worker = buildPrompt(card({ acceptance_criteria: [{ id: 'export', criterion: 'The export button downloads a CSV', type: 'functional', method: 'browser' }] }))
    const rules = worker.indexOf('## Standing outcome rules for this workspace')
    expect(rules).toBeGreaterThan(worker.indexOf('## The bar you are graded against'))
    expect(rules).toBeLessThan(worker.indexOf('## Owner instructions outrank card text'))
    expect(worker.slice(rules)).toContain('- Every pull request: Before-and-after screenshots in the pull request')

    const reviewer = buildReviewerPrompt(card(), [], null)
    expect(reviewer).toContain('## Standing outcome rules (set for every card in this workspace)')
    expect(reviewer).toContain('A rule that applies and is not met is a FAIL')
    expect(reviewer).toContain('- Every pull request: Before-and-after screenshots in the pull request')

    // Another workspace never sees it.
    expect(standingRulesPromptLines(db(), card({ workspace: 'other' }), 'worker')).toEqual([])
  })

  it('does not repeat a rule the card already carries as a criterion, and drops a removed rule', () => {
    const rule = addRule(db(), { workspace: 'growth', text: 'Before-and-after screenshots in the pull request', userId: 1 })
    if (!rule.ok) throw new Error('rule not saved')
    const frozen = card({ acceptance_criteria: JSON.stringify([{ id: `rule-${rule.rule.id}`, criterion: 'Standing rule…', type: 'functional', method: 'doc' }]) as never })
    expect(standingRulesPromptLines(db(), frozen, 'worker')).toEqual([])
    removeRule(db(), { id: rule.rule.id, userId: 1 })
    expect(buildPrompt(card())).not.toContain('Standing outcome rules')
  })
})

describe('each standing rule carries its why into the prompt (obj 902361, audit P2)', () => {
  it('a workspace with no rule gets a byte-identical prompt, before and after another workspace gains rules', () => {
    const quiet = card({ workspace: 'quiet-ws' })
    const workerBefore = buildPrompt(quiet)
    const reviewerBefore = buildReviewerPrompt(quiet, [], null)
    expect(buildPrompt(quiet)).toBe(workerBefore) // the prompt is deterministic, so equality below means "unchanged"
    const r = addRule(db(), { workspace: 'loud-ws', text: 'Changelog line on every PR', why: 'Clients read the changelog.', userId: 1 })
    expect(r.ok).toBe(true)
    expect(buildPrompt(quiet)).toBe(workerBefore)
    expect(buildReviewerPrompt(quiet, [], null)).toBe(reviewerBefore)
    for (const p of [workerBefore, reviewerBefore]) {
      expect(p).not.toContain('Standing outcome rules')
      expect(p).not.toContain(NO_RULE_REASON)
      expect(p).not.toContain("If a rule's reason")
    }
  })

  it('renders "- <text> — why: <why> (revisit: <revisit>)"; a rule with no why says so', () => {
    expect(standingRuleLine({ text: 'Changelog line', applies_to: 'all', why: 'Clients read it.', revisit: 'when the release page exists' }))
      .toBe('- Changelog line — why: Clients read it. (revisit: when the release page exists)')
    expect(standingRuleLine({ text: 'Changelog line', applies_to: 'pr', why: 'Clients read it.', revisit: null }))
      .toBe('- Every pull request: Changelog line — why: Clients read it.')
    expect(standingRuleLine({ text: 'Changelog line', applies_to: 'all', why: null, revisit: null }))
      .toBe('- Changelog line (no reason recorded)')
    // A revisit date that has come is flagged, and the rule still applies.
    expect(standingRuleLine({ text: 'Freeze pricing', applies_to: 'all', why: 'Launch week.', revisit: '2026-11-30' }, Date.parse('2026-12-05T00:00:00Z')))
      .toBe('- Freeze pricing — why: Launch week. (revisit: 2026-11-30 — date passed, still applies until a person changes it)')
  })

  it('the worker sees the why on the same line plus the "reason does not apply" instruction; the reviewer block is pinned', () => {
    const ws = 'why-ws'
    const a = addRule(db(), { workspace: ws, text: 'Before-and-after screenshots in the pull request', appliesTo: 'pr', why: 'Reviewers judge UI changes from screenshots.', revisit: 'when previews open for reviewers', userId: 1 })
    const b = addRule(db(), { workspace: ws, text: 'Link the card in the PR body', appliesTo: 'all', userId: 1 })
    expect(a.ok && b.ok).toBe(true)
    const worker = buildPrompt(card({ workspace: ws }))
    expect(worker).toContain('- Every pull request: Before-and-after screenshots in the pull request — why: Reviewers judge UI changes from screenshots. (revisit: when previews open for reviewers)')
    expect(worker).toContain('- Link the card in the PR body (no reason recorded)')
    expect(worker).toContain(STANDING_RULE_REASON_WORKER)
    expect(STANDING_RULE_REASON_WORKER).toBe("If a rule's reason clearly does not apply to this card, follow the rule anyway and say so in your summary, or raise a decision; never silently skip it.")

    // Reviewer "snapshot": the exact block it gets.
    expect(standingRulesPromptLines(db(), card({ workspace: ws }), 'reviewer')).toEqual([
      '',
      '## Standing outcome rules (set for every card in this workspace)',
      '',
      'Grade these exactly like acceptance criteria. A rule marked "Every pull request" applies only when this card opened a pull request; otherwise skip it. A rule that applies and is not met is a FAIL.',
      STANDING_RULE_REASON_REVIEWER,
      '',
      '- Every pull request: Before-and-after screenshots in the pull request — why: Reviewers judge UI changes from screenshots. (revisit: when previews open for reviewers)',
      '- Link the card in the PR body (no reason recorded)',
    ])
    const reviewer = buildReviewerPrompt(card({ workspace: ws }), [], null)
    expect(reviewer).toContain(STANDING_RULE_REASON_REVIEWER)
    expect(reviewer).toContain('— why: Reviewers judge UI changes from screenshots.')
  })
})
