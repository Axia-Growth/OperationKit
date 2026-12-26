import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 904838 — Decision inbox Phase 2/3: before a bot's ask reaches Needs you,
// (1) the workspace's own context may already answer it (cited, never a floor
// kind, never against a saved rule or a person's answer), and (2) "merge this
// PR?" on a safe PR is merged quietly through the guarded merge. Both behind a
// switch, default OFF, with a shadow mode that only writes audit rows.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-policy-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-policy'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_DECISION_RULES_ENABLED = '1'
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'vault')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
delete process.env.CC_DECISION_CONTEXT_FILTER
delete process.env.CC_DECISION_AUTO_MERGE_SAFE

vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
const closeCardsForMergedPr = vi.hoisted(() => vi.fn(async (_i: { repo: string; prNumber: number }) => [] as unknown[]))
vi.mock('./merged-pr-close.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./merged-pr-close.js')>()),
  closeCardsForMergedPr,
}))

const { getDb, initDb } = await import('../db/index.js')
const { raiseDecision, quietMergeTasks } = await import('./decisions.js')
const ctx = await import('./decision-context-filter.js')
const qm = await import('./decision-quiet-merge.js')
const audit = await import('./decision-policy-audit.js')
const { decideMergeAutoDeploy } = await import('./merge-deploy-gate.js')
const { saveDecisionRule } = await import('./decision-raise-policy.js')

const WS = 'alpha'
const SHA = 'a'.repeat(40)
const db = () => getDb()

const opts = (a: string, b: string) => [
  { key: 'A', label: a, pros: ['p'], cons: ['c'], next: `I do ${a}.` },
  { key: 'B', label: b, pros: ['p'], cons: ['c'], next: `I do ${b}.` },
]
/** A routine ask (no money / legal / deploy / destructive / sign-in / direction words). */
const exportAsk = (extra: Partial<{ question: string; context: string; options: ReturnType<typeof opts> }> = {}) => ({
  context: 'The weekly report export is ready to wire up. The worker needs a file format before it writes the exporter.',
  question: 'Which file format should the weekly report export use?',
  options: opts('CSV', 'JSON'),
  recommended: 'B',
  recommended_why: 'JSON keeps nested fields.',
  ...extra,
})
const passage = (text: string, authoritative = true, ref = 'workspaces/alpha/decisions/2026-12-01-report-format.md'): import('./decision-context-filter.js').ContextPassage =>
  ({ source: 'kb', ref, text, authoritative })
const ANSWER = 'Decision: the weekly report export always uses CSV format so the finance sheet can import it.'

function card(o: { status?: string; verdict?: string | null; headSha?: string | null; prNumber?: number | null; origin?: string | null; type?: string; repo?: string } = {}): number {
  const pr = o.prNumber === undefined ? 12 : o.prNumber
  return Number(db().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, type, project, pr_number, pr_url, ai_review_verdict, ai_review_head_sha, origin)
     VALUES (?, 'general', ?, 1, ?, ?, 'operationkit', ?, ?, ?, ?, ?)`,
  ).run(
    `Card ${Math.random().toString(36).slice(2, 7)}`, WS, o.status ?? 'review', o.type ?? 'task', pr,
    pr ? `https://github.com/${o.repo ?? 'acme/app'}/pull/${pr}` : null,
    o.verdict === undefined ? 'pass' : o.verdict, o.headSha === undefined ? SHA : o.headSha, o.origin ?? 'manual',
  ).lastInsertRowid)
}
const raise = (cardId: number, briefing: unknown, extra: Record<string, unknown> = {}) =>
  raiseDecision(db(), { objective_id: cardId, workspace: WS, source: 'worker', agent_slug: 'worker-bot', briefing: briefing as never, ...extra })
const auditRows = () => db().prepare('SELECT * FROM decision_policy_audit ORDER BY id').all() as import('./decision-policy-audit.js').PolicyAuditRow[]
const stateOf = (id: number) => (db().prepare('SELECT state FROM decisions WHERE id = ?').get(id) as { state: string }).state

let lookup: ReturnType<typeof vi.fn>

beforeAll(() => {
  initDb()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
})
afterAll(() => {
  ctx.setContextLookupForTests(null)
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => {
  lookup = vi.fn(() => [] as unknown[])
  ctx.setContextLookupForTests(lookup as never)
  db().prepare('DELETE FROM decisions').run()
  db().prepare('DELETE FROM decision_rules').run()
  db().prepare('DELETE FROM decision_policy_audit').run()
  db().prepare('DELETE FROM objectives').run()
  delete process.env.CC_DECISION_CONTEXT_FILTER
  delete process.env.CC_DECISION_AUTO_MERGE_SAFE
  quietMergeTasks.length = 0
})
afterEach(() => {
  delete process.env.CC_DECISION_CONTEXT_FILTER
  delete process.env.CC_DECISION_AUTO_MERGE_SAFE
})

describe('switches', () => {
  it('parse: no row / anything else = off; 1 = on; shadow = shadow', () => {
    expect(ctx.parsePolicyMode(null)).toBe('off')
    expect(ctx.parsePolicyMode('0')).toBe('off')
    expect(ctx.parsePolicyMode('yes please')).toBe('off')
    expect(ctx.parsePolicyMode('1')).toBe('on')
    expect(ctx.parsePolicyMode('shadow')).toBe('shadow')
    expect(ctx.contextFilterMode(db())).toBe('off')
    expect(qm.autoMergeSafeMode(db())).toBe('off')
  })
})

describe('passageAnswer (pure)', () => {
  const b = exportAsk()
  it('answers when the passage states the decision and names exactly one option', () => {
    expect(ctx.passageAnswer(b, ANSWER)).toMatchObject({ answer: 'A' })
  })
  it('two options named = ambiguous, never an answer', () => {
    expect(ctx.passageAnswer(b, 'Decision: the weekly report export uses CSV format or JSON format, depending.')).toMatchObject({ answer: null, ambiguous: true })
  })
  it('an option named only to rule it out = ambiguous', () => {
    expect(ctx.passageAnswer(b, 'Decision for the weekly report export format: never CSV.')).toMatchObject({ answer: null, ambiguous: true })
  })
  it('no decisive word, or not about this question = no answer', () => {
    expect(ctx.passageAnswer(b, 'The weekly report export format might be CSV.').answer).toBeNull()
    expect(ctx.passageAnswer(b, 'We decided the invoice reminder uses CSV.').answer).toBeNull()
  })
})

describe('covered_by_context', () => {
  it('switch off: today\'s behaviour, the context is never even read, no audit row', () => {
    lookup.mockReturnValue([passage(ANSWER)])
    const r = raise(card(), exportAsk())
    expect(r.ok && r.policy?.action).toBe('not_a_person_call')
    expect(lookup).not.toHaveBeenCalled()
    expect(auditRows()).toHaveLength(0)
  })

  it('on: a non-floor ask explicitly answered by cited context is settled without anyone, cited on the card and in the audit log', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    lookup.mockReturnValue([passage(ANSWER)])
    const id = card()
    const r = raise(id, exportAsk())
    if (!r.ok) throw new Error('raise failed')
    expect(r.policy?.action).toBe('covered_by_context')
    expect(r.policy?.chosen).toBe('A')
    expect(r.policy?.citation).toContain('workspaces/alpha/decisions/2026-12-01-report-format.md')
    expect(r.policy?.text).toContain('go with A (CSV)')
    expect(stateOf(r.decision.id)).toBe('withdrawn')
    expect(db().prepare("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open'").get()).toEqual({ n: 0 })
    const rows = auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'covered_by_context', mode: 'live', workspace: WS, objective_id: id, decision_id: r.decision.id, agent_slug: 'worker-bot', outcome: 'settled' })
    expect(rows[0].citation).toContain('always uses CSV')
    const line = db().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND event_type = 'decision' ORDER BY id DESC LIMIT 1").get(id) as { title: string; metadata: string }
    expect(line.title).toContain('notes already answer it')
    expect(JSON.parse(line.metadata).policy).toBe('covered_by_context')
    // The lookup is asked for THIS workspace only.
    expect(lookup.mock.calls.every(c => c[0] === WS)).toBe(true)
  })

  it('floor kinds always reach a person, even with an answering passage', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    const floors = [
      exportAsk({ question: 'Which plan should we pay for the weekly report export, $20 or $40?', options: opts('CSV plan', 'JSON plan') }),
      exportAsk({ question: 'Should we deploy the weekly report export format change to production now?' }),
      exportAsk({ question: 'Should we email every customer the weekly report export in CSV format?' }),
      exportAsk({ question: 'Which contract terms apply to the weekly report export format?' }),
      exportAsk({ question: 'Which API key should the weekly report export use for its login?' }),
    ]
    for (const f of floors) {
      lookup.mockReturnValue([passage(`Decision: ${f.question} Always CSV.`)])
      const r = raise(card(), f)
      expect(r.ok && r.policy?.action).not.toBe('covered_by_context')
    }
    // A secret form is a sign-in call by construction.
    lookup.mockReturnValue([passage(ANSWER)])
    const s = raise(card(), exportAsk(), { secret_request: { name: 'REPORT_TOKEN', instructions: 'From the vendor settings page.' } })
    expect(s.ok && s.policy?.action).not.toBe('covered_by_context')
    expect(auditRows()).toHaveLength(0)
    expect(ctx.checkContext(db(), { workspace: WS, briefing: exportAsk({ question: 'Should we send the weekly report export to the client?' }), kind: null }, () => [passage(ANSWER)]))
      .toMatchObject({ settle: false, floor: true })
  })

  it('conflicting or ambiguous context raises the decision as today', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    // Two sources disagree.
    lookup.mockReturnValue([passage(ANSWER), passage('Decision: the weekly report export format is JSON for every client.', true, 'workspaces/alpha/decisions/b.md')])
    expect(ctx.checkContext(db(), { workspace: WS, briefing: exportAsk(), kind: null })).toMatchObject({ settle: false, conflict: true })
    let r = raise(card(), exportAsk())
    expect(r.ok && r.policy?.action).toBe('not_a_person_call')
    // One passage names both options.
    lookup.mockReturnValue([passage('Decision: the weekly report export format can be CSV format or JSON format.')])
    expect(ctx.checkContext(db(), { workspace: WS, briefing: exportAsk(), kind: null })).toMatchObject({ settle: false, conflict: true })
    // A saved rule (the person's earlier answer) says the other option.
    lookup.mockReturnValue([passage(ANSWER)])
    saveDecisionRule(db(), { workspace: WS, question: 'What file format do weekly report exports use for finance?', answer: 'JSON. Keep nested fields.', kind: null, sourceDecisionId: null, createdBy: 'operator' })
    expect(ctx.checkContext(db(), { workspace: WS, briefing: exportAsk(), kind: null })).toMatchObject({ settle: false, conflict: true })
    db().prepare('DELETE FROM decision_rules').run()
    // Operator's typed answer to a similar question picked the other option.
    db().prepare(
      `INSERT INTO decisions (objective_id, workspace, source, state, context, question, options, chosen, decided_by, decided_at)
       VALUES (?, ?, 'worker', 'decided', 'c', 'Which file format for the weekly report export to finance?', ?, 'B', 'operator', datetime('now','-40 days'))`,
    ).run(card(), WS, JSON.stringify(opts('CSV', 'JSON')))
    expect(ctx.checkContext(db(), { workspace: WS, briefing: exportAsk(), kind: null })).toMatchObject({ settle: false, conflict: true })
    r = raise(card(), exportAsk())
    expect(r.ok && r.policy?.action).not.toBe('covered_by_context')
    expect(auditRows()).toHaveLength(0)
  })

  it('no citation (nothing in the workspace answers it) = not settled from context', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    lookup.mockReturnValue([passage('Meeting notes: we talked about the weekly report export and file formats.')])
    const r = raise(card(), exportAsk())
    expect(r.ok && r.policy?.action).not.toBe('covered_by_context')
    expect(auditRows()).toHaveLength(0)
  })

  it('direction calls settle only from an authoritative source, and otherwise reach a person', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    const arch = exportAsk({ question: 'Which architecture should the weekly report export use?', options: opts('Batch job', 'Streaming service') })
    lookup.mockReturnValue([passage('Decision: the weekly report export architecture is a batch job.', false, 'workspaces/alpha/notes/chat.md')])
    let r = raise(card(), arch)
    expect(r.ok && r.policy).toBeUndefined() // raised: an open Needs you item
    expect(r.ok && stateOf(r.decision.id)).toBe('open')
    db().prepare("UPDATE decisions SET state = 'withdrawn' WHERE state = 'open'").run()
    lookup.mockReturnValue([passage('Decision: the weekly report export architecture is a batch job.', true)])
    r = raise(card(), arch)
    expect(r.ok && r.policy?.action).toBe('covered_by_context')
  })

  it('switch off: an architecture ask is defaulted exactly as today', () => {
    const arch = exportAsk({ question: 'Which architecture should the weekly report export use?', options: opts('Batch job', 'Streaming service') })
    const r = raise(card(), arch)
    expect(r.ok && r.policy?.action).toBe('not_a_person_call')
  })

  it('shadow mode settles nothing but writes an audit row', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = 'shadow'
    lookup.mockReturnValue([passage(ANSWER)])
    const r = raise(card(), exportAsk())
    expect(r.ok && r.policy?.action).toBe('not_a_person_call') // today's outcome, unchanged
    const rows = auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'covered_by_context', mode: 'shadow', outcome: 'would_settle' })
    expect(rows[0].text).toContain('Shadow (nothing settled)')
    expect(rows[0].citation).toContain('always uses CSV')
  })

  it('a person raising it themselves is never filtered', () => {
    process.env.CC_DECISION_CONTEXT_FILTER = '1'
    lookup.mockReturnValue([passage(ANSWER)])
    const r = raiseDecision(db(), { objective_id: card(), workspace: WS, source: 'owner', briefing: exportAsk() as never })
    expect(r.ok && r.policy).toBeUndefined()
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('workspace wall (real knowledge-base lookup)', () => {
  it('a lookup for one workspace never returns another workspace\'s notes', () => {
    const vault = process.env.SECOND_BRAIN_ROOT as string
    for (const [ws, fmt] of [['alpha', 'CSV'], ['beta', 'JSON']] as const) {
      fs.mkdirSync(path.join(vault, 'workspaces', ws, 'decisions'), { recursive: true })
      fs.writeFileSync(path.join(vault, 'workspaces', ws, 'decisions', 'report.md'), `# Report export\n\nDecision: the weekly report export always uses ${fmt} format.\n`)
    }
    fs.mkdirSync(path.join(vault, 'workspaces', 'beta', 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(vault, 'workspaces', 'beta', 'decisions', 'pager.md'), '# Pager\n\nDecision: the pager rotation tooling always uses Opsgenie.\n')
    const alpha = ctx.defaultContextLookup('alpha', 'weekly report export format pager rotation tooling Opsgenie')
    expect(alpha.length).toBeGreaterThan(0)
    expect(alpha.every(p => !p.ref.includes('workspaces/beta'))).toBe(true)
    expect(alpha.some(p => p.text.includes('Opsgenie'))).toBe(false)
    const beta = ctx.defaultContextLookup('beta', 'weekly report export format')
    expect(beta.every(p => !p.ref.includes('workspaces/alpha'))).toBe(true)
    // Through the real gate: alpha's ask is answered from alpha's page (CSV), never beta's.
    expect(ctx.checkContext(db(), { workspace: 'alpha', briefing: exportAsk(), kind: null }, ctx.defaultContextLookup)).toMatchObject({ settle: true, chosen: 'A' })
    expect(ctx.checkContext(db(), { workspace: 'beta', briefing: exportAsk(), kind: null }, ctx.defaultContextLookup)).toMatchObject({ settle: true, chosen: 'B' })
    // An invalid workspace = no context at all (never "search everything").
    expect(ctx.defaultContextLookup('', 'weekly report export')).toEqual([])
    expect(ctx.defaultContextLookup('../beta', 'weekly report export')).toEqual([])
  })
})

describe('auto_merge_safe_pr', () => {
  const mergeAsk = (extra: Partial<{ question: string; context: string }> = {}) => ({
    context: 'The PR for this card is open and the AI review passed. The worker is waiting before it lands the change.',
    question: 'Should we merge PR #12 now?',
    options: opts('Merge it', 'Wait'),
    recommended: 'A',
    recommended_why: 'Review passed and CI is green.',
    ...extra,
  })

  it('switch off: today\'s behaviour (defaulted, nothing merged, no audit)', () => {
    const r = raise(card(), mergeAsk())
    expect(r.ok && r.policy?.action).toBe('not_a_person_call')
    expect(quietMergeTasks).toHaveLength(0)
    expect(auditRows()).toHaveLength(0)
  })

  it('on: a safe PR ask is settled without a Needs you item and the quiet merge starts; a missing GitHub credential raises it to a person', async () => {
    process.env.CC_DECISION_AUTO_MERGE_SAFE = '1'
    const id = card()
    const r = raise(id, mergeAsk())
    if (!r.ok) throw new Error('raise failed')
    expect(r.policy?.action).toBe('auto_merge_safe_pr')
    expect(stateOf(r.decision.id)).toBe('withdrawn')
    const row = auditRows()[0]
    expect(row).toMatchObject({ action: 'auto_merge_safe_pr', mode: 'live', repo: 'acme/app', pr_number: 12 })
    expect(quietMergeTasks).toHaveLength(1)
    await Promise.all(quietMergeTasks)
    // No GitHub credential in tests → the merge cannot be checked → a person is asked.
    const after = audit.getPolicyAudit(db(), row.id)
    expect(after?.outcome).toBe('escalated')
    expect(after?.reopened_decision_id).toBeTruthy()
    expect(stateOf(after!.reopened_decision_id!)).toBe('open')
  })

  it('each failed precondition keeps it in Needs you (switch on)', () => {
    process.env.CC_DECISION_AUTO_MERGE_SAFE = '1'
    const cases: Array<[string, number, ReturnType<typeof mergeAsk>]> = [
      ['production deploy', card(), mergeAsk({ question: 'Should we merge PR #12 and deploy it to production?' })],
      ['failing AI review', card({ verdict: 'fail' }), mergeAsk()],
      ['no AI review', card({ verdict: null }), mergeAsk()],
      ['review did not record its commit', card({ headSha: null }), mergeAsk()],
      ['production-issue fix', card({ origin: 'production-issue' }), mergeAsk()],
      ['still working', card({ status: 'working' }), mergeAsk()],
      ['project card', card({ type: 'project' }), mergeAsk()],
      ['reserved PR 645', card({ prNumber: 645, repo: 'your-org/operationkit' }), mergeAsk({ question: 'Should we merge PR #645 now?' })],
    ]
    for (const [why, id, ask] of cases) {
      const r = raise(id, ask)
      expect(r.ok && r.policy, why).toBeUndefined()
      expect(r.ok && stateOf(r.decision.id), why).toBe('open')
      db().prepare("UPDATE decisions SET state = 'withdrawn' WHERE state = 'open'").run()
    }
    expect(quietMergeTasks).toHaveLength(0)
    expect(auditRows()).toHaveLength(0)
  })

  it('shadow: nothing merged, today\'s outcome, one audit row', () => {
    process.env.CC_DECISION_AUTO_MERGE_SAFE = 'shadow'
    const r = raise(card(), mergeAsk())
    expect(r.ok && r.policy?.action).toBe('not_a_person_call')
    expect(quietMergeTasks).toHaveLength(0)
    expect(auditRows()).toEqual([expect.objectContaining({ action: 'auto_merge_safe_pr', mode: 'shadow', outcome: 'would_merge', pr_number: 12 })])
  })

  it('scoping / architecture asks still reach a person with the switch on', () => {
    process.env.CC_DECISION_AUTO_MERGE_SAFE = '1'
    const r = raise(card(), mergeAsk({ question: 'What scope should the next PR take: the exporter only, or the importer too?' }))
    expect(r.ok && r.policy).toBeUndefined()
  })
})

describe('runQuietMerge (live checks at merge time)', () => {
  const files = (paths: string[]) => vi.fn(async (_c: string, args: string[]) => {
    if (args.includes('files')) return JSON.stringify({ files: paths.map(p => ({ path: p })) })
    throw new Error('unexpected call')
  })
  function candidate() {
    const id = card()
    const m = qm.quietMergeCandidate(db(), { objectiveId: id, briefing: { context: 'c', question: 'Merge PR #12?', options: opts('Merge', 'Wait'), recommended: 'A', recommended_why: 'w' } })
    if (!m.ok) throw new Error(`not a candidate: ${m.reason}`)
    const auditId = audit.writePolicyAudit(db(), { workspace: WS, decisionId: 1, objectiveId: id, loopId: null, agentSlug: 'w', action: 'auto_merge_safe_pr', mode: 'live', kind: null, category: 'merge_pr', question: 'Merge PR #12?', text: 't', outcome: 'merging', repo: m.repo, prNumber: m.prNumber })
    return { m, auditId }
  }

  it('merges when every check holds, records it, and the merged-PR webhook never auto-deploys it', async () => {
    const { m, auditId } = candidate()
    const merge = vi.fn(async () => ({ ok: true as const, repo: 'acme/app', prNumber: 12, prUrl: '', headSha: SHA, ci: 'all 3 check(s) green', migrationPaths: [] }))
    const closeCard = vi.fn()
    const escalate = vi.fn(() => 99)
    const out = await qm.runQuietMerge(db(), { auditId, candidate: m, decisionId: 1 }, { exec: files(['app/client/src/x.tsx']), merge, closeCard, escalate })
    expect(out.outcome).toBe('merged')
    expect(merge).toHaveBeenCalledTimes(1)
    expect(escalate).not.toHaveBeenCalled()
    expect(closeCard).toHaveBeenCalledWith('acme/app', 12)
    expect(audit.getPolicyAudit(db(), auditId!)?.outcome).toBe('merged')
    expect(audit.isQuietPolicyMerge(db(), 'acme/app', 12)).toBe(true)
    expect(decideMergeAutoDeploy(db(), 'acme/app', 12)).toEqual({ deploy: false, reason: 'quiet_policy_merge' })
    expect(decideMergeAutoDeploy(db(), 'acme/app', 13).deploy).toBe(true)
  })

  it.each([
    ['red CI', { ok: false as const, status: 409, code: 'ci_not_green' as const, error: 'CI is not green on PR #12: check(s) red: gate. Nothing was merged and the card was not closed.' }],
    ['pending CI', { ok: false as const, status: 409, code: 'ci_not_green' as const, error: 'CI is not green on PR #12: check(s) still running: gate.', pending: true }],
    ['conflict', { ok: false as const, status: 409, code: 'pr_not_mergeable' as const, error: 'PR #12 is not cleanly mergeable (GitHub says DIRTY).' }],
    ['stale review', { ok: false as const, status: 409, code: 'review_stale' as const, error: 'The AI review passed commit aaaa, but PR #12 is now at bbbb.' }],
  ])('%s → raised to a person, nothing merged', async (_why, refusal) => {
    const { m, auditId } = candidate()
    const escalate = vi.fn(() => 77)
    const out = await qm.runQuietMerge(db(), { auditId, candidate: m, decisionId: 1 }, { exec: files(['app/client/src/x.tsx']), merge: vi.fn(async () => refusal), escalate, closeCard: vi.fn() })
    expect(out.outcome).toBe('escalated')
    expect(escalate).toHaveBeenCalledTimes(1)
    const row = audit.getPolicyAudit(db(), auditId!)
    expect(row?.outcome).toBe('escalated')
    expect(row?.reopened_decision_id).toBe(77)
    expect(audit.isQuietPolicyMerge(db(), 'acme/app', 12)).toBe(false)
  })

  it('a risky change (migration, rebuild, workflow) is raised, never merged', async () => {
    for (const p of ['app/server/src/db/schema/x.ts', 'app/Dockerfile', '.github/workflows/gate.yml', 'app/package.json']) {
      const { m, auditId } = candidate()
      const merge = vi.fn()
      const escalate = vi.fn(() => 5)
      const out = await qm.runQuietMerge(db(), { auditId, candidate: m, decisionId: 1 }, { exec: files(['app/client/src/a.tsx', p]), merge: merge as never, escalate })
      expect(out.outcome, p).toBe('escalated')
      expect(merge, p).not.toHaveBeenCalled()
    }
    expect(qm.riskyPaths(['app/client/src/a.tsx', 'docs/x.md'])).toEqual([])
  })
})

describe('audit table', () => {
  it('is additive: created by initDb, idempotent, and writes / lists / flags / undoes', () => {
    const cols = (db().prepare('PRAGMA table_info(decision_policy_audit)').all() as Array<{ name: string }>).map(c => c.name)
    for (const c of ['id', 'ts', 'workspace', 'decision_id', 'objective_id', 'loop_id', 'agent_slug', 'action', 'kind', 'category', 'owner_user_id', 'citation', 'text', 'flagged_by', 'flagged_at', 'reverted_at']) expect(cols).toContain(c)
    initDb()
    const id = audit.writePolicyAudit(db(), { workspace: WS, decisionId: 3, objectiveId: null, loopId: null, agentSlug: null, action: 'covered_by_context', mode: 'live', kind: null, category: 'other', question: 'q', citation: 'kb: x', text: 't' })!
    expect(audit.listPolicyAudit(db(), { workspaces: [WS] }).map(r => r.id)).toEqual([id])
    expect(audit.listPolicyAudit(db(), { workspaces: ['beta'] })).toEqual([])
    expect(audit.listPolicyAudit(db(), { workspaces: [] })).toEqual([])
    expect(audit.flagPolicyAudit(db(), id, 'operator')?.flagged_by).toBe('operator')
    expect(audit.undoRefusal(audit.getPolicyAudit(db(), id)!)).toBeNull()
    expect(audit.markPolicyAuditUndone(db(), id, 'operator', 44)?.reverted_at).toBeTruthy()
    expect(audit.undoRefusal(audit.getPolicyAudit(db(), id)!)?.code).toBe('already_undone')
  })
})
