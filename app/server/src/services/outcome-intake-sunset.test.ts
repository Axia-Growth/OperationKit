/**
 * obj 904956 — the standing-rule list (`outcome_rules`) under the end-date rule:
 * a rule no person saved needs its why, gets an end date, drops out of the worker
 * and reviewer prompts and of what a bot is told is in force once that date
 * passes, and stays in the list marked ended. A person renews it. A rule a person
 * saved never ends. A workspace with no rule gets a byte-identical prompt.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

process.env.JWT_SECRET = 'test-secret-outcome-intake-sunset-x'
const TMP_DB = path.join(os.tmpdir(), `cc-outcome-intake-sunset-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('./context-builder.js', () => ({ buildContext: () => '' }))

const { initDb, getDb } = await import('../db/index.js')
const { buildPrompt } = await import('./prompt-builder.js')
const { buildReviewerPrompt } = await import('./session-manager.js')
const { addRule, listRules, activeRules, renewOutcomeRule, standingRulesPromptLines } = await import('./outcome-intake.js')
const { ruleProvenanceLine } = await import('../../../shared/outcome-intake.js')
const { OUTCOME_RULE_SUNSET_COLUMNS } = await import('../db/schema/outcome-intake.js')

type Db = Parameters<typeof addRule>[0]
const db = () => getDb() as unknown as Db
const DAY = 86_400_000
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0)
const iso = (t: number) => new Date(t).toISOString()
const ADMIN = 1

const card = (over: Partial<Objective> = {}): Objective =>
  ({
    id: 999996, title: 'Add the export button', description: 'Build it.', status: 'working', agent_context: 'general', workspace: 'growth',
    project: null, category: 'build', parent_id: null, depth: 0, completion_goal: 'One open PR with CI green.', acceptance_criteria: null, approved_plan: null,
    ai_review_verdict: null, ai_review_findings: null, workflow_hint: null, type: 'task', effort: 'medium', model: 'default',
    delegate_mode: false, create_pr: false, has_blockers: false, session_count: 0, created_at: '2026-11-23T00:00:00Z', updated_at: '2026-11-23T00:00:00Z',
    ...over,
  }) as Objective

/** The rule lines of a prompt at a pinned time. */
const lines = (audience: 'worker' | 'reviewer', now: number) => {
  vi.useFakeTimers({ now, toFake: ['Date'] })
  try { return standingRulesPromptLines(db(), card(), audience).join('\n') } finally { vi.useRealTimers() }
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(ADMIN)
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
})

beforeEach(() => {
  listRules(db(), 'growth') // makes sure the table exists
  getDb().prepare('DELETE FROM outcome_rules').run()
})

describe('storage is additive', () => {
  it('outcome_rules gains only nullable columns', () => {
    const cols = getDb().prepare('PRAGMA table_info(outcome_rules)').all() as { name: string; notnull: number; dflt_value: unknown }[]
    for (const [name] of OUTCOME_RULE_SUNSET_COLUMNS) {
      expect(cols.find(c => c.name === name)).toMatchObject({ notnull: 0, dflt_value: null })
    }
    expect(OUTCOME_RULE_SUNSET_COLUMNS.map(c => c[0])).toEqual(['ends_at', 'renewed_by'])
  })
})

describe('a workspace with no rules', () => {
  it('gets a byte-identical prompt, worker and reviewer, with and without the rule section code path', () => {
    expect(standingRulesPromptLines(db(), card(), 'worker')).toEqual([])
    expect(standingRulesPromptLines(db(), card(), 'reviewer')).toEqual([])
    const worker = buildPrompt(card())
    const reviewer = buildReviewerPrompt(card(), [], null)
    // A rule in ANOTHER workspace, and an ENDED rule in this one, change nothing: same bytes.
    addRule(db(), { workspace: 'other', text: 'Screenshots on every PR', userId: ADMIN, why: 'Reviewers cannot run the app.' })
    addRule(db(), { workspace: 'growth', text: 'Retry flaky deploys once', userId: null, why: 'The registry times out.', now: Date.now() - 31 * DAY })
    expect(buildPrompt(card())).toBe(worker)
    expect(buildReviewerPrompt(card(), [], null)).toBe(reviewer)
    expect(worker).not.toContain('Standing outcome rules')
  })
})

describe('a rule no person saved (a bot, a worker or the system)', () => {
  it('is refused with no why, even when the caller does not ask for one', () => {
    const out = addRule(db(), { workspace: 'growth', text: 'Retry flaky deploys once', userId: null })
    expect(out).toMatchObject({ ok: false, code: 'why_required' })
    expect(listRules(db(), 'growth')).toEqual([])
  })

  it('gets an end date 30 days from the save and no last_confirmed (no person confirmed it)', () => {
    const out = addRule(db(), { workspace: 'growth', text: 'Retry flaky deploys once', userId: null, why: 'The registry times out.', now: T0 })
    expect(out.ok && out.rule).toMatchObject({ author: 'system', ends_at: iso(T0 + 30 * DAY), ended: false, last_confirmed: null, renewed_by: null })
  })

  it('after the end date it is absent from both prompts and from what a bot is told is in force, and still in the list', () => {
    const out = addRule(db(), { workspace: 'growth', text: 'Retry flaky deploys once', appliesTo: 'all', userId: null, why: 'The registry times out.', now: T0 })
    const id = out.ok ? out.rule.id : 0
    const row = () => getDb().prepare('SELECT * FROM outcome_rules WHERE id = ?').get(id)
    const stored = row()
    for (const audience of ['worker', 'reviewer'] as const) {
      expect(lines(audience, T0 + 29 * DAY)).toContain('- Retry flaky deploys once — why: The registry times out.')
      expect(lines(audience, T0 + 31 * DAY)).toBe('')
    }
    expect(activeRules(db(), 'growth', T0 + 31 * DAY)).toEqual([])
    expect(listRules(db(), 'growth', T0 + 31 * DAY)).toEqual([expect.objectContaining({ id, ended: true, author: 'system', why: 'The registry times out.' })])
    // Not deleted, not rewritten.
    expect(row()).toEqual(stored)
    expect(row()).toMatchObject({ deleted_at: null })
  })

  it('a person renews it and it applies again; it keeps its author and shows who renewed it', () => {
    const out = addRule(db(), { workspace: 'growth', text: 'Retry flaky deploys once', appliesTo: 'all', userId: null, why: 'The registry times out.', now: T0 })
    const id = out.ok ? out.rule.id : 0
    const t = T0 + 40 * DAY
    expect(lines('worker', t)).toBe('')
    const renewed = renewOutcomeRule(db(), { id, userId: ADMIN, now: t })
    expect(renewed.ok && renewed.rule).toMatchObject({
      author: 'system', created_by: null, ended: false, ends_at: iso(t + 30 * DAY), renewed_by: ADMIN, renewed_by_name: 'operator',
      last_confirmed: iso(t).slice(0, 19).replace('T', ' '),
    })
    expect(lines('worker', t + DAY)).toContain('- Retry flaky deploys once — why: The registry times out.')
    expect(lines('reviewer', t + DAY)).toContain('- Retry flaky deploys once')
    expect(lines('worker', t + 31 * DAY)).toBe('')
  })
})

describe('a rule a person saved', () => {
  it('never ends, and has nothing to renew', () => {
    const out = addRule(db(), { workspace: 'growth', text: 'Screenshots on every PR', appliesTo: 'all', userId: ADMIN, why: 'Reviewers cannot run the app.', requireWhy: true })
    const id = out.ok ? out.rule.id : 0
    expect(out.ok && out.rule).toMatchObject({ author: 'person', author_name: 'operator', ends_at: null, ended: false })
    expect(getDb().prepare('SELECT ends_at FROM outcome_rules WHERE id = ?').get(id)).toEqual({ ends_at: null })
    expect(lines('worker', T0 + 3650 * DAY)).toContain('- Screenshots on every PR — why: Reviewers cannot run the app.')
    expect(renewOutcomeRule(db(), { id, userId: ADMIN })).toMatchObject({ ok: false, code: 'does_not_end' })
    // Even a stray end date in the column cannot end a person's rule.
    getDb().prepare("UPDATE outcome_rules SET ends_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id)
    expect(activeRules(db(), 'growth', T0)).toEqual([expect.objectContaining({ id, ended: false, ends_at: null })])
  })

  it('an old person rule with no why stays valid as it is', () => {
    getDb().prepare("INSERT INTO outcome_rules (workspace, text, applies_to, created_by, created_at) VALUES ('growth', 'Old rule from before', 'all', ?, '2026-06-01 09:00:00')").run(ADMIN)
    expect(activeRules(db(), 'growth', T0 + 3650 * DAY)).toEqual([expect.objectContaining({ text: 'Old rule from before', why: null, ends_at: null, ended: false })])
  })
})

describe('an existing rule no person saved, from before this change (no end date)', () => {
  it('gets the window from the deploy of the change, not a past date, and is not ended silently', () => {
    getDb().prepare("INSERT INTO outcome_rules (workspace, text, applies_to, created_by, created_at) VALUES ('growth', 'Prefer squash merges', 'all', NULL, '2026-06-01 09:00:00')").run()
    const deployed = Date.parse((getDb().prepare("SELECT value FROM settings WHERE key = 'rule_sunset_started_at'").get() as { value: string }).value)
    expect(deployed).toBeGreaterThan(Date.parse('2026-06-01T09:00:00Z'))
    expect(listRules(db(), 'growth', deployed + DAY)).toEqual([expect.objectContaining({ ended: false, ends_at: iso(deployed + 30 * DAY) })])
    expect(listRules(db(), 'growth', deployed + 31 * DAY)).toEqual([expect.objectContaining({ ended: true })])
    // The stored row was not touched.
    expect(getDb().prepare('SELECT ends_at, renewed_by FROM outcome_rules').get()).toEqual({ ends_at: null, renewed_by: null })
  })
})

describe('the line shown under each rule in the app', () => {
  it('says who wrote it, why, and when it ends or that it does not', () => {
    expect(ruleProvenanceLine({ author: 'person', author_name: 'operator', why: 'Clients read it.', revisit: null, ends_at: null, ended: false, renewed_by_name: null }))
      .toBe('Written by operator · Why: Clients read it. · Does not end')
    expect(ruleProvenanceLine({ author: 'system', author_name: null, why: 'The registry times out.', revisit: '2027-03-01', ends_at: '2026-12-31T09:00:00.000Z', ended: false, renewed_by_name: 'operator' }))
      .toBe('Written by a bot or the system · Why: The registry times out. · Revisit: 2027-03-01 · Ends 2026-12-31 · Renewed by operator')
    expect(ruleProvenanceLine({ author: 'system', author_name: null, why: null, revisit: null, ends_at: '2026-12-31T09:00:00.000Z', ended: true, renewed_by_name: null }))
      .toBe('Written by a bot or the system · No reason recorded · Ended 2026-12-31')
  })
})
