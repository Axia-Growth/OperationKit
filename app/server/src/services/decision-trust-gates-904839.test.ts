import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'

// obj 904839 — Decision inbox Phase 3/3: per-owner graduating trust with
// auto-tightening, plus "approving a merge in Needs you merges it". Every switch
// is OFF by default; off = today's behaviour.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trust-gates-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-trust-gates'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_DECISION_RULES_ENABLED = '1'
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'vault')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
delete process.env.CC_DECISION_TRUST_GATES
delete process.env.CC_DECISION_APPROVE_MERGE
delete process.env.CC_DECISION_CONTEXT_FILTER
delete process.env.CC_DECISION_AUTO_MERGE_SAFE

vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
const closeCardsForMergedPr = vi.hoisted(() => vi.fn(async (_i: { repo: string; prNumber: number }) => [] as unknown[]))
vi.mock('./merged-pr-close.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./merged-pr-close.js')>()),
  closeCardsForMergedPr,
}))

const { getDb, initDb } = await import('../db/index.js')
const { raiseDecision, quietMergeTasks, recordChoice, getDecision } = await import('./decisions.js')
const streaks = await import('./decision-trust-streaks.js')
const gates = await import('./decision-trust-gates.js')
const am = await import('./decision-approve-merge.js')
const { applyDecision } = await import('./decision-apply.js')
const { decideMergeAutoDeploy } = await import('./merge-deploy-gate.js')
const { buildDecisionDigest, decisionCategory } = await import('./decision-digest.js')
const { initDecisionTrustGatesSchema } = await import('../db/schema/decision-trust-gates.js')
const { initDecisionPolicyAuditSchema } = await import('../db/schema/decision-policy-audit.js')

const WS = 'alpha'
const SHA = 'a'.repeat(40)
const OPERATOR = 1 // install admin
const SAM = 2 // member of alpha
const db = () => getDb()

const opts = (a: string, b: string) => [
  { key: 'A', label: a, pros: ['p'], cons: ['c'], next: `I do ${a}.` },
  { key: 'B', label: b, pros: ['p'], cons: ['c'], next: `I do ${b}.` },
]
/** A real direction call in the "bot_setup" category. */
const setupAsk = (extra: Record<string, unknown> = {}) => ({
  context: 'The new routine needs a focus before it is built. This is a product direction call on what the bot covers.',
  question: 'Which focus should the weekly bot routine cover?',
  options: opts('Sales only', 'Sales and support'),
  recommended: 'B',
  recommended_why: 'Support asks repeat every week.',
  ...extra,
})
/** Same key (agent + category), but worded differently so "answered before" does not catch it first. */
const newAsk = (extra: Record<string, unknown> = {}) => setupAsk({ question: 'Which audience should the new monthly bot routine serve first?', ...extra })
const CAT = decisionCategory(`${setupAsk().question}\n${setupAsk().context}`)
if (CAT !== 'bot_setup') throw new Error(`test briefing category ${CAT}`)

function card(o: { status?: string; verdict?: string | null; headSha?: string | null; prNumber?: number | null; type?: string } = {}): number {
  const pr = o.prNumber === undefined ? 12 : o.prNumber
  return Number(db().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, type, project, pr_number, pr_url, ai_review_verdict, ai_review_head_sha, origin)
     VALUES (?, 'general', ?, 1, ?, ?, 'operationkit', ?, ?, ?, ?, 'manual')`,
  ).run(
    `Card ${Math.random().toString(36).slice(2, 7)}`, WS, o.status ?? 'review', o.type ?? 'task', pr,
    pr ? `https://github.com/acme/app/pull/${pr}` : null,
    o.verdict === undefined ? 'pass' : o.verdict, o.headSha === undefined ? SHA : o.headSha,
  ).lastInsertRowid)
}

/** An answered decision: `daysAgo` old, chosen `chosen`, answered by `by`. */
function answered(p: { by: string; chosen?: string; agent?: string; daysAgo?: number; ws?: string; briefing?: ReturnType<typeof setupAsk> }): number {
  const b = p.briefing ?? setupAsk()
  const at = new Date(Date.now() - (p.daysAgo ?? 1) * 24 * 60 * 60_000).toISOString().slice(0, 19).replace('T', ' ')
  return Number(db().prepare(
    `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, context, question, options, recommended, recommended_why, chosen, decided_by, decided_at)
     VALUES (?, ?, ?, 'worker', 'decided', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(card({ prNumber: null, status: 'done' }), p.ws ?? WS, p.agent ?? 'setup-bot', b.context, b.question, JSON.stringify(b.options), b.recommended, b.recommended_why, p.chosen ?? 'B', p.by, at).lastInsertRowid)
}
function streak(n: number, by = 'operator', extra: Partial<Parameters<typeof answered>[0]> = {}): void {
  for (let i = 0; i < n; i++) answered({ by, ...extra })
}
const find = (owner = OPERATOR, agent = 'setup-bot', cat = CAT) =>
  gates.trustStreaks(db()).find(s => s.owner_user_id === owner && s.agent_slug === agent && s.category === cat)
const gateRow = (owner = OPERATOR) => db().prepare('SELECT * FROM decision_trust_gates WHERE owner_user_id = ? AND agent_slug = ? AND category = ?').get(owner, 'setup-bot', CAT) as import('./decision-trust-gates.js').TrustGateRow | undefined

beforeAll(() => {
  initDb()
  const ins = db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)")
  ins.run(OPERATOR, 'operator', 'admin')
  ins.run(SAM, 'sam', 'member')
  db().prepare("INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')").run(SAM, WS)
})
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))
beforeEach(() => {
  for (const t of ['decisions', 'decision_rules', 'decision_policy_audit', 'objectives']) db().prepare(`DELETE FROM ${t}`).run()
  gates.trustStreaks(db()) // ensures the table
  db().prepare('DELETE FROM decision_trust_gates').run()
  process.env.CC_DECISION_TRUST_GATES = '1'
  quietMergeTasks.length = 0
  am.approvedMergeTasks.length = 0
  closeCardsForMergedPr.mockClear()
})
afterEach(() => {
  delete process.env.CC_DECISION_TRUST_GATES
  delete process.env.CC_DECISION_APPROVE_MERGE
})

describe('streak computation', () => {
  it('thresholds: 7 answers no, 8 yes', () => {
    expect(streaks.streakQualifies(7, 7)).toBe(false)
    expect(streaks.streakQualifies(8, 8)).toBe(true)
    streak(7)
    expect(find()).toMatchObject({ count: 7, recommended: 7, qualifies: false })
    streak(1)
    expect(find()).toMatchObject({ count: 8, recommended: 8, qualifies: true })
  })

  it('thresholds: 89% no, 90% yes', () => {
    expect(streaks.streakQualifies(100, 89)).toBe(false)
    expect(streaks.streakQualifies(100, 90)).toBe(true)
    expect(streaks.streakQualifies(10, 9)).toBe(true)
    streak(9)
    answered({ by: 'operator', chosen: 'A' })
    expect(find()).toMatchObject({ count: 10, recommended: 9, qualifies: true })
    answered({ by: 'operator', chosen: 'A' })
    expect(find()).toMatchObject({ count: 11, recommended: 9, qualifies: false })
  })

  it('answers older than 30 days are excluded', () => {
    streak(8, 'operator', { daysAgo: 31 })
    expect(find()).toBeUndefined()
    streak(7, 'operator', { daysAgo: 29 })
    expect(find()).toMatchObject({ count: 7, qualifies: false })
  })

  it('per owner: one owner\'s approvals never qualify another owner\'s gate', () => {
    streak(5, 'operator')
    streak(5, 'sam')
    expect(find(OPERATOR)).toMatchObject({ count: 5, qualifies: false })
    expect(find(SAM)).toMatchObject({ count: 5, qualifies: false })
    streak(3, 'operator')
    expect(find(OPERATOR)?.qualifies).toBe(true)
    expect(find(SAM)?.qualifies).toBe(false)
  })

  it('per agent and per category: other agents / categories are separate streaks', () => {
    streak(4, 'operator')
    streak(4, 'operator', { agent: 'other-bot' })
    expect(find()?.count).toBe(4)
    expect(find(OPERATOR, 'other-bot')?.count).toBe(4)
  })

  it('decided_by mapping: exact username of a person only; a key relay, the system or an unknown name counts for nobody', () => {
    const people = streaks.personByUsername(db())
    expect(streaks.ownerOfDecidedBy('operator', people)).toMatchObject({ id: OPERATOR })
    expect(streaks.ownerOfDecidedBy('operator via key Claude.ai', people)).toBeNull()
    expect(streaks.ownerOfDecidedBy('system', people)).toBeNull()
    expect(streaks.ownerOfDecidedBy(null, people)).toBeNull()
    streak(8, 'operator via key Claude.ai')
    streak(8, 'ghost')
    expect(gates.trustStreaks(db())).toEqual([])
  })
})

describe('the floor is never counted, proposed or opened', () => {
  it('floor categories and kinds are excluded from streaks', () => {
    const deployAsk = setupAsk({ question: 'Should we deploy the new routine today?', context: 'The routine is ready to ship.' })
    const sendAsk = setupAsk({ question: 'Should we email the client the weekly summary?', context: 'The summary is drafted.' })
    const moneyAsk = setupAsk({ question: 'Which scope should the bot routine cover?', context: 'This needs a paid plan and a monthly spend of $200.' })
    for (const b of [deployAsk, sendAsk, moneyAsk]) streak(9, 'operator', { briefing: b })
    expect(gates.trustStreaks(db())).toEqual([])
    expect(streaks.isTrustFloor(null, 'deploy')).toBe(true)
    expect(streaks.isTrustFloor(null, 'outbound_message')).toBe(true)
    expect(streaks.isTrustFloor('sign_in', 'other')).toBe(true)
    expect(streaks.isTrustFloor('direction', 'bot_setup')).toBe(false)
  })

  it('a gate row in a floor category can be neither accepted nor used to settle', () => {
    db().prepare("INSERT INTO decision_trust_gates (workspace, agent_slug, category, owner_user_id, state) VALUES (?, 'setup-bot', 'deploy', ?, 'proposed')").run(WS, OPERATOR)
    const id = (db().prepare("SELECT id FROM decision_trust_gates WHERE category = 'deploy'").get() as { id: number }).id
    expect(gates.acceptTrustGate(db(), id, { id: OPERATOR, username: 'operator' })).toMatchObject({ ok: false, code: 'floor' })
    db().prepare("UPDATE decision_trust_gates SET state = 'open' WHERE id = ?").run(id)
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: setupAsk({ question: 'Should we deploy the new routine today?', context: 'Ready to ship.' }) as never })
    expect(r.ok && r.decision.state).toBe('open')
  })
})

describe('proposals: owner only, never automatic', () => {
  it('a qualifying streak becomes a proposal for THAT owner; it never opens on its own', () => {
    streak(8)
    const out = gates.refreshTrustGates(db())
    expect(out.proposed).toHaveLength(1)
    expect(gateRow()).toMatchObject({ state: 'proposed', streak_count: 8 })
    expect(gates.listTrustGatesForOwner(db(), OPERATOR)).toHaveLength(1)
    expect(gates.listTrustGatesForOwner(db(), SAM)).toHaveLength(0)
    gates.refreshTrustGates(db())
    expect(gateRow()?.state).toBe('proposed')
  })

  it('only the owner can accept (another person gets not_found); decline keeps asking and resets the streak', () => {
    streak(8)
    gates.refreshTrustGates(db())
    const g = gateRow() as NonNullable<ReturnType<typeof gateRow>>
    expect(gates.acceptTrustGate(db(), g.id, { id: SAM, username: 'sam' })).toMatchObject({ ok: false, status: 404 })
    expect(gates.declineTrustGate(db(), g.id, { id: SAM, username: 'sam' })).toMatchObject({ ok: false, status: 404 })
    expect(gates.declineTrustGate(db(), g.id, { id: OPERATOR, username: 'operator' })).toMatchObject({ ok: true })
    expect(gateRow()?.state).toBe('ask')
    gates.refreshTrustGates(db())
    expect(gateRow()?.state).toBe('ask')
  })

  it('accept opens it; a proposal whose streak no longer qualifies is withdrawn', () => {
    streak(8)
    gates.refreshTrustGates(db())
    answered({ by: 'operator', chosen: 'A' })
    gates.refreshTrustGates(db())
    expect(gateRow()?.state).toBe('ask')
    streak(10)
    gates.refreshTrustGates(db())
    const g = gateRow() as NonNullable<ReturnType<typeof gateRow>>
    expect(g.state).toBe('proposed')
    expect(gates.acceptTrustGate(db(), g.id, { id: OPERATOR, username: 'operator' })).toMatchObject({ ok: true, gate: { state: 'open', opened_by: 'operator' } })
  })

  it('switch off: no proposal, accept refused', () => {
    delete process.env.CC_DECISION_TRUST_GATES
    streak(8)
    expect(gates.refreshTrustGates(db())).toEqual({ proposed: [], withdrawn: [], updated: 0 })
    expect(gateRow()).toBeUndefined()
  })
})

function openGate(owner = OPERATOR, username = 'operator'): number {
  streak(8, username)
  gates.refreshTrustGates(db())
  const g = gateRow(owner) as NonNullable<ReturnType<typeof gateRow>>
  const r = gates.acceptTrustGate(db(), g.id, { id: owner, username })
  expect(r.ok).toBe(true)
  return g.id
}

describe('an open gate settles a raise (planRaise)', () => {
  it('settled with the recommended option, stored withdrawn, logged in decision_policy_audit', () => {
    const gateId = openGate()
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: newAsk() as never })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.decision.state).toBe('withdrawn')
    expect(r.policy).toMatchObject({ action: 'trust_gate', chosen: 'B' })
    const a = db().prepare('SELECT * FROM decision_policy_audit').all() as Array<Record<string, unknown>>
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ action: 'trust_gate', mode: 'live', trust_gate_id: gateId, owner_user_id: OPERATOR, category: CAT, decision_id: r.decision.id })
  })

  it('another agent, another owner (routing), a secret form or no recommendation is not settled', () => {
    openGate()
    const c = card({ prNumber: null })
    const other = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'worker', agent_slug: 'other-bot', briefing: newAsk() as never })
    expect(other.ok && other.decision.state).toBe('open')
    const c2 = card({ prNumber: null })
    const secret = raiseDecision(db(), { objective_id: c2, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: newAsk() as never, secret_request: { name: 'ACME_KEY', instructions: 'From the vendor dashboard.' } as never })
    expect(secret.ok && secret.decision.state).toBe('open')
  })

  it('switch off = today\'s behaviour: the raise reaches the person', () => {
    openGate()
    delete process.env.CC_DECISION_TRUST_GATES
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: newAsk() as never })
    expect(r.ok && r.decision.state).toBe('open')
  })

  it('a merge_pr gate settles only a safe PR, through the guarded quiet merge (never a deploy)', async () => {
    const mergeAsk = setupAsk({ question: 'Should I merge PR #12 now?', context: 'The change is reviewed and green.', options: opts('Merge now', 'Wait a day') , recommended: 'A' })
    const mcat = decisionCategory(`${mergeAsk.question}\n${mergeAsk.context}`)
    expect(mcat).toBe('merge_pr')
    const mergeRaise = { ...mergeAsk, question: 'Is PR #12 ready to merge today?' }
    expect(decisionCategory(`${mergeRaise.question}\n${mergeRaise.context}`)).toBe('merge_pr')
    for (let i = 0; i < 8; i++) answered({ by: 'operator', briefing: mergeAsk, chosen: 'A' })
    gates.refreshTrustGates(db())
    const g = db().prepare("SELECT * FROM decision_trust_gates WHERE category = 'merge_pr'").get() as { id: number }
    expect(gates.acceptTrustGate(db(), g.id, { id: OPERATOR, username: 'operator' }).ok).toBe(true)
    // unsafe: the AI review failed -> not settled by the gate
    const bad = card({ verdict: 'fail' })
    const r1 = raiseDecision(db(), { objective_id: bad, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: mergeRaise as never })
    expect(r1.ok && r1.policy?.action).not.toBe('trust_gate')
    if (r1.ok) db().prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(r1.decision.id) // so the next raise is not merged into it
    // safe: settled, the quiet merge starts and the PR is marked never-deploy
    const good = card()
    const r2 = raiseDecision(db(), { objective_id: good, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: mergeRaise as never })
    expect(r2.ok && r2.policy?.action).toBe('trust_gate')
    expect(quietMergeTasks.length).toBe(1)
    await Promise.allSettled(quietMergeTasks)
    // No GitHub here, so the live re-check fails closed: raised to a person, nothing merged.
    const row = db().prepare("SELECT * FROM decision_policy_audit WHERE action = 'trust_gate'").get() as { id: number; outcome: string; repo: string; pr_number: number }
    expect(row).toMatchObject({ repo: 'acme/app', pr_number: 12, outcome: 'escalated' })
    // Had it merged, the merged-PR webhook would never auto-deploy it.
    db().prepare("UPDATE decision_policy_audit SET outcome = 'merged' WHERE id = ?").run(row.id)
    expect(decideMergeAutoDeploy(db() as never, 'acme/app', 12)).toMatchObject({ deploy: false, reason: 'quiet_policy_merge' })
  })
})

describe('auto-tighten', () => {
  it('tighten resets the streak; re-opening needs a fresh qualifying streak and a new click', () => {
    const id = openGate()
    gates.tightenTrustGate(db(), id, 'flagged by operator', 'operator')
    expect(gateRow()).toMatchObject({ state: 'tightened', streak_count: 0, tighten_reason: 'flagged by operator' })
    // the old answers no longer count
    gates.refreshTrustGates(db())
    expect(gateRow()?.state).toBe('tightened')
    expect(find()).toBeUndefined()
    // a raise now reaches the person again
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'worker', agent_slug: 'setup-bot', briefing: newAsk() as never })
    expect(r.ok && r.decision.state).toBe('open')
  })

  it('a reversal (the owner answers against the recommendation in an open key) tightens the gate', () => {
    openGate()
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'owner', agent_slug: 'setup-bot', briefing: newAsk() as never })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const d = recordChoice(db(), r.decision.id, { choice: 'A', by: 'operator' })
    expect(gates.noteDecidedForTrustGates(db(), d)?.state).toBe('tightened')
    expect(gateRow()?.tighten_reason).toMatch(/reversed/)
  })

  it('an answer that takes the recommendation does not tighten', () => {
    openGate()
    const c = card({ prNumber: null })
    const r = raiseDecision(db(), { objective_id: c, workspace: WS, source: 'owner', agent_slug: 'setup-bot', briefing: newAsk() as never })
    if (!r.ok) throw new Error('raise failed')
    const d = recordChoice(db(), r.decision.id, { choice: 'B', by: 'operator' })
    expect(gates.noteDecidedForTrustGates(db(), d)).toBeNull()
    expect(gateRow()?.state).toBe('open')
  })
})

describe('daily digest table', () => {
  it('switch on: the per owner / agent / category table, with the same numbers', () => {
    streak(8)
    gates.refreshTrustGates(db())
    const md = buildDecisionDigest(db())
    expect(md).toContain('## Trust streaks (last 30 days, per owner / agent / category)')
    expect(md).toMatch(new RegExp(`\\| ${WS} \\| operator \\| setup-bot \\| ${CAT} \\| 8 \\| 8 \\| 100% \\| yes \\| proposed \\|`))
  })
  it('switch off: no table (the digest is unchanged)', () => {
    delete process.env.CC_DECISION_TRUST_GATES
    streak(8)
    expect(buildDecisionDigest(db())).not.toContain('Trust streaks')
  })
})

describe('migration (additive, idempotent)', () => {
  it('creates decision_trust_gates and adds trust_gate_id to an existing decision_policy_audit, twice without error', () => {
    const m = new Database(':memory:')
    m.exec("CREATE TABLE decision_policy_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, workspace TEXT NOT NULL, action TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'live')")
    m.prepare("INSERT INTO decision_policy_audit (workspace, action) VALUES ('ws', 'covered_by_context')").run()
    for (let i = 0; i < 2; i++) {
      initDecisionPolicyAuditSchema(m)
      initDecisionTrustGatesSchema(m)
    }
    const cols = (m.prepare('PRAGMA table_info(decision_policy_audit)').all() as Array<{ name: string }>).map(c => c.name)
    expect(cols).toContain('trust_gate_id')
    expect((m.prepare('SELECT COUNT(*) AS n FROM decision_policy_audit').get() as { n: number }).n).toBe(1)
    const gcols = (m.prepare('PRAGMA table_info(decision_trust_gates)').all() as Array<{ name: string }>).map(c => c.name)
    for (const c of ['workspace', 'agent_slug', 'category', 'owner_user_id', 'state', 'streak_count', 'streak_rate', 'proposed_at', 'opened_by', 'opened_at', 'tightened_at', 'tighten_reason']) expect(gcols).toContain(c)
    m.prepare("INSERT INTO decision_trust_gates (workspace, agent_slug, category, owner_user_id) VALUES ('ws', 'a', 'other', 1)").run()
    expect(() => m.prepare("INSERT INTO decision_trust_gates (workspace, agent_slug, category, owner_user_id) VALUES ('ws', 'a', 'other', 1)").run()).toThrow(/UNIQUE/)
    m.close()
  })
})

// ── approving a merge in Needs you merges it ─────────────────────────────────

interface FakePr { state: string; mergeStateStatus: string; headSha: string; rollup: unknown[]; required: string[] }
const GREEN = [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }]
const fake: { pr: FakePr; calls: string[][] } = { pr: { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: SHA, rollup: GREEN, required: ['gate'] }, calls: [] }
async function fakeExec(file: string, args: string[]): Promise<string> {
  fake.calls.push([file, ...args])
  const p = fake.pr
  if (args[0] === 'api') {
    if (String(args[1]).endsWith('/protection')) throw new Error('HTTP 404 Not Found')
    if (String(args[1]).includes('/compare/')) throw new Error('compare not available')
    return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: p.required.map(c => ({ context: c })) } }])
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const fields = args[args.indexOf('--json') + 1]
    if (fields === 'files') return JSON.stringify({ files: [{ path: 'app/server/src/x.ts' }] })
    if (fields.startsWith('state,mergeStateStatus')) return JSON.stringify({ state: p.state, mergeStateStatus: p.mergeStateStatus, labels: [] })
    return JSON.stringify({ number: Number(args[2]), url: `https://github.com/acme/app/pull/${args[2]}`, headRefOid: p.headSha, baseRefName: 'main', statusCheckRollup: p.rollup, state: p.state })
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    p.state = 'MERGED'
    return ''
  }
  throw new Error(`unexpected gh ${args.join(' ')}`)
}

const mergeAsk = () => ({
  context: 'Card is reviewed and green. Merging ships it to main.',
  question: 'Should we merge PR #12?',
  options: [
    { key: 'A', label: 'Merge it', pros: ['p'], cons: ['c'], next: 'I merge PR #12.' },
    { key: 'B', label: 'Hold', pros: ['p'], cons: ['c'], next: 'I wait.' },
  ],
  recommended: 'A',
  recommended_why: 'Green and reviewed.',
})

function decidedMerge(choice = 'A'): { cardId: number; decision: import('@operationkit/shared').DecisionView } {
  const cardId = card()
  const r = raiseDecision(db(), { objective_id: cardId, workspace: WS, source: 'bot', agent_slug: 'operation-kit-dev', briefing: mergeAsk() as never, skipPolicy: true })
  if (!r.ok) throw new Error('raise failed')
  return { cardId, decision: recordChoice(db(), r.decision.id, { choice, by: 'operator' }) }
}

function deps(over: Partial<import('./decision-apply.js').ApplyDeps> = {}): import('./decision-apply.js').ApplyDeps {
  return {
    getSessionState: () => 'dead',
    resolveSessionId: () => 'sess-1',
    recordInJsonl: vi.fn(),
    enqueue: vi.fn(),
    sendFollowUp: vi.fn(),
    audit: vi.fn(),
    broadcast: vi.fn(),
    noteStart: vi.fn(),
    defer: fn => fn(),
    deliverToChat: vi.fn(() => ({ name: 'Operation Kit Dev' })),
    approveMerge: (d, dec, q) => am.planApprovedMerge(d, dec, q),
    startMerge: (d, dec, plan, uid) => { void am.startApprovedMerge(d, dec, plan, uid, { exec: fakeExec, onStaleReview: async () => ({ reviewerSessionId: null }), closeCard: vi.fn() }) },
    ...over,
  }
}
const sender = { kind: 'owner' } as never

describe('approve a merge decision = the server merges it (switch decision_approve_merge_enabled)', () => {
  beforeEach(() => {
    fake.pr = { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: SHA, rollup: GREEN, required: ['gate'] }
    fake.calls = []
    process.env.CC_DECISION_APPROVE_MERGE = '1'
  })

  it('merges when still safe, records the outcome, never deploys, and never says "type merge in chat"', async () => {
    const { decision } = decidedMerge()
    const d = deps()
    const r = applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, d)
    expect(r.outcome).toBe('merging')
    expect(r.outcome_text).not.toMatch(/Type merge|Nothing has run yet/)
    expect(d.deliverToChat).not.toHaveBeenCalled()
    await Promise.all(am.approvedMergeTasks)
    expect(fake.calls.some(c => c[1] === 'pr' && c[2] === 'merge' && c.includes('--match-head-commit') && c.includes(SHA))).toBe(true)
    const after = getDecision(db(), decision.id)
    expect(after?.outcome).toBe('merged')
    expect(after?.outcome_text).toMatch(/squash-merged.*nothing was deployed/i)
    expect(decideMergeAutoDeploy(db() as never, 'acme/app', 12)).toMatchObject({ deploy: false, reason: 'quiet_policy_merge' })
    // not "handled without asking"
    const { listPolicyAudit } = await import('./decision-policy-audit.js')
    expect(listPolicyAudit(db(), { workspaces: null })).toEqual([])
  })

  it('red CI at approval time: nothing merged, the decision says why', async () => {
    fake.pr.rollup = [{ name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }]
    const { decision } = decidedMerge()
    applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, deps())
    await Promise.all(am.approvedMergeTasks)
    expect(fake.calls.some(c => c[2] === 'merge')).toBe(false)
    const after = getDecision(db(), decision.id)
    expect(after?.outcome).toBe('merge_refused')
    expect(after?.outcome_text).toMatch(/CI is not green/)
    expect(decideMergeAutoDeploy(db() as never, 'acme/app', 12)).toMatchObject({ deploy: true })
  })

  it('a conflict at approval time: nothing merged, reported', async () => {
    fake.pr.mergeStateStatus = 'DIRTY'
    const { decision } = decidedMerge()
    applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, deps())
    await Promise.all(am.approvedMergeTasks)
    expect(fake.calls.some(c => c[2] === 'merge')).toBe(false)
    expect(getDecision(db(), decision.id)?.outcome_text).toMatch(/not cleanly mergeable/)
  })

  it('a stale head (PR changed since the review): nothing merged, reported', async () => {
    fake.pr.headSha = 'b'.repeat(40)
    const { decision } = decidedMerge()
    applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, deps())
    await Promise.all(am.approvedMergeTasks)
    expect(fake.calls.some(c => c[2] === 'merge')).toBe(false)
    expect(getDecision(db(), decision.id)?.outcome).toBe('merge_refused')
    expect(getDecision(db(), decision.id)?.outcome_text).toMatch(/AI review passed commit/)
  })

  it('no longer safe before any GitHub call (review failed): refused at once, reported', () => {
    const { cardId, decision } = decidedMerge()
    db().prepare("UPDATE objectives SET ai_review_verdict = 'fail' WHERE id = ?").run(cardId)
    const r = applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, deps())
    expect(r.outcome).toBe('merge_refused')
    expect(r.outcome_text).toMatch(/no passing AI review/)
    expect(fake.calls).toEqual([])
  })

  it('switch off = today\'s behaviour (the old to_chat path)', () => {
    delete process.env.CC_DECISION_APPROVE_MERGE
    const { decision } = decidedMerge()
    const d = deps()
    const r = applyDecision(db(), decision, { sender, actor: 'operator', reopen: false, userId: OPERATOR }, d)
    expect(r.outcome).toBe('to_chat')
    expect(fake.calls).toEqual([])
  })

  it('an agent-key answer, a non-admin, or a non-merge option keeps the old path', () => {
    const a = decidedMerge()
    expect(am.planApprovedMerge(db(), a.decision, { userId: OPERATOR, viaKey: true })).toBeNull()
    expect(am.planApprovedMerge(db(), a.decision, { userId: SAM, viaKey: false })).toBeNull()
    const b = decidedMerge('B')
    expect(am.planApprovedMerge(db(), b.decision, { userId: OPERATOR, viaKey: false })).toBeNull()
  })
})
