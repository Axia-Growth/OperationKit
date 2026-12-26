import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 904839 — trust-gate routes: a proposal is visible only to its owner and
// opens only on that owner's click in the browser; the switches are an install
// admin's, default off; Flag / Undo of a trust-gate settle tightens the gate;
// approving a merge decision in Needs you starts the server's merge (switch on)
// and changes nothing while the switch is off.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trust-gate-routes-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-trust-gate-routes'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.CC_DECISION_RULES_ENABLED = '1'
delete process.env.CC_DECISION_TRUST_GATES
delete process.env.CC_DECISION_APPROVE_MERGE

vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp: vi.fn((sid: string) => sid),
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter, __setDecisionApplyDeps } = await import('./decisions.js')
const { writePolicyAudit } = await import('../services/decision-policy-audit.js')
const gates = await import('../services/decision-trust-gates.js')
const { planApprovedMerge } = await import('../services/decision-approve-merge.js')
const { decisionCategory } = await import('../services/decision-digest.js')

let server: http.Server
let base: string
const cookies: Record<string, string> = {}
let bearerAdmin: string
const OPERATOR = 1 // install admin
const SAM = 2 // member of ws
const WS = 'ws'
const SHA = 'b'.repeat(40)

async function call(method: string, url: string, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

const opts = (a: string, b: string) => [
  { key: 'A', label: a, pros: ['p'], cons: ['c'], next: `I do ${a}.` },
  { key: 'B', label: b, pros: ['p'], cons: ['c'], next: `I do ${b}.` },
]
const ASK = {
  context: 'The new routine needs a focus before it is built. This is a product direction call on what the bot covers.',
  question: 'Which focus should the weekly bot routine cover?',
  recommended: 'B',
  recommended_why: 'Support asks repeat every week.',
}
const CAT = decisionCategory(`${ASK.question}\n${ASK.context}`)

function card(o: { pr?: number | null; status?: string } = {}): number {
  const pr = o.pr === undefined ? null : o.pr
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, type, project, pr_number, pr_url, ai_review_verdict, ai_review_head_sha, origin)
     VALUES (?, 'general', ?, 1, ?, 'task', 'operationkit', ?, ?, 'pass', ?, 'manual')`,
  ).run(`Card ${Math.random().toString(36).slice(2, 7)}`, WS, o.status ?? 'done', pr, pr ? `https://github.com/acme/app/pull/${pr}` : null, SHA).lastInsertRowid)
}

/** 8 answers by `by`, all taking the recommendation = a qualifying streak. */
function streak(by: string, n = 8): void {
  const at = new Date(Date.now() - 24 * 60 * 60_000).toISOString().slice(0, 19).replace('T', ' ')
  const ins = getDb().prepare(
    `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, context, question, options, recommended, recommended_why, chosen, decided_by, decided_at)
     VALUES (?, ?, 'setup-bot', 'worker', 'decided', ?, ?, ?, 'B', ?, 'B', ?, ?)`,
  )
  for (let i = 0; i < n; i++) ins.run(card(), WS, ASK.context, ASK.question, JSON.stringify(opts('Sales only', 'Sales and support')), ASK.recommended_why, by, at)
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(OPERATOR, 'operator', 'admin')
  ins.run(SAM, 'sam', 'member')
  db.prepare('INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, ?)').run(SAM, WS, 'member')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const secret = process.env.JWT_SECRET as string
  for (const [id, name, role] of [[OPERATOR, 'operator', 'admin'], [SAM, 'sam', 'member']] as const) {
    cookies[name] = `token=${jwt.sign({ id, username: name, role }, secret, { expiresIn: '1h' })}`
  }
  bearerAdmin = `Bearer ${jwt.sign({ id: OPERATOR, username: 'operator', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['decision_policy_audit', 'decisions', 'objectives']) db.prepare(`DELETE FROM ${t}`).run()
  gates.trustStreaks(db)
  db.prepare('DELETE FROM decision_trust_gates').run()
  db.prepare("DELETE FROM settings WHERE key IN ('decision_trust_gates_enabled', 'decision_approve_merge_enabled')").run()
})
afterEach(() => {
  delete process.env.CC_DECISION_TRUST_GATES
  delete process.env.CC_DECISION_APPROVE_MERGE
  __setDecisionApplyDeps(null)
})

describe('switches', () => {
  it('both default off; only an install admin in the browser changes them; every change is recorded', async () => {
    const r = await call('GET', '/api/decisions/trust-gates/switches', { cookie: cookies.sam })
    expect(r.json.switches).toEqual({ trust_gates: 'off', approve_merge: 'off' })
    expect((await call('PUT', '/api/decisions/trust-gates/switches', { cookie: cookies.sam, body: { trust_gates: 'on' } })).status).toBe(403)
    expect((await call('PUT', '/api/decisions/trust-gates/switches', { headers: { Authorization: bearerAdmin }, body: { trust_gates: 'on' } })).status).toBe(403)
    expect((await call('PUT', '/api/decisions/trust-gates/switches', { cookie: cookies.operator, body: { trust_gates: 'maybe' } })).status).toBe(400)
    const on = await call('PUT', '/api/decisions/trust-gates/switches', { cookie: cookies.operator, body: { trust_gates: 'on', approve_merge: 'on' } })
    expect(on.status).toBe(200)
    expect(on.json.switches).toEqual({ trust_gates: 'on', approve_merge: 'on' })
    const changes = getDb().prepare("SELECT key FROM setting_changes WHERE key IN ('decision_trust_gates_enabled', 'decision_approve_merge_enabled')").all()
    expect(changes.length).toBeGreaterThanOrEqual(2)
  })
})

describe('proposals', () => {
  it('switch off: nothing is listed and accept is a 404', async () => {
    streak('operator')
    const r = await call('GET', '/api/decisions/trust-gates', { cookie: cookies.operator })
    expect(r.json).toEqual({ enabled: false, gates: [] })
    expect((await call('POST', '/api/decisions/trust-gates/1/accept', { cookie: cookies.operator })).status).toBe(404)
  })

  it('a proposal is listed only for its owner and opens only on that owner\'s click', async () => {
    process.env.CC_DECISION_TRUST_GATES = '1'
    streak('operator')
    const operator = await call('GET', '/api/decisions/trust-gates', { cookie: cookies.operator })
    expect(operator.json.gates).toHaveLength(1)
    const g = operator.json.gates[0]
    expect(g).toMatchObject({ state: 'proposed', category: CAT, agent_slug: 'setup-bot', can_accept: true })
    // another person never sees it and cannot accept it (not found, not "forbidden")
    expect((await call('GET', '/api/decisions/trust-gates', { cookie: cookies.sam })).json.gates).toEqual([])
    expect((await call('POST', `/api/decisions/trust-gates/${g.id}/accept`, { cookie: cookies.sam })).status).toBe(404)
    // a bearer token (not the browser) is refused, even for the owner
    expect((await call('POST', `/api/decisions/trust-gates/${g.id}/accept`, { headers: { Authorization: bearerAdmin } })).status).toBe(403)
    expect(gates.getTrustGate(getDb(), g.id)?.state).toBe('proposed')
    const ok = await call('POST', `/api/decisions/trust-gates/${g.id}/accept`, { cookie: cookies.operator })
    expect(ok.status).toBe(200)
    expect(ok.json.gate).toMatchObject({ state: 'open', opened_by: 'operator' })
    // "Ask me again" closes it
    const closed = await call('POST', `/api/decisions/trust-gates/${g.id}/close`, { cookie: cookies.operator })
    expect(closed.json.gate.state).toBe('tightened')
  })

  it('decline keeps asking and resets the streak', async () => {
    process.env.CC_DECISION_TRUST_GATES = '1'
    streak('operator')
    const g = (await call('GET', '/api/decisions/trust-gates', { cookie: cookies.operator })).json.gates[0]
    const r = await call('POST', `/api/decisions/trust-gates/${g.id}/decline`, { cookie: cookies.operator })
    expect(r.json.gate).toMatchObject({ state: 'ask' })
    expect((await call('GET', '/api/decisions/trust-gates', { cookie: cookies.operator })).json.gates.filter((x: { state: string }) => x.state === 'proposed')).toEqual([])
  })
})

describe('Flag / Undo of a trust-gate settle tightens the gate', () => {
  function settled(gateId: number): number {
    const c = card({ status: 'working' })
    const d = Number(getDb().prepare(
      `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, context, question, options, recommended, recommended_why, withdrawn_reason)
       VALUES (?, ?, 'setup-bot', 'worker', 'withdrawn', ?, 'Which audience should the new monthly bot routine serve first?', ?, 'B', 'r', 'Not asked: trust gate')`,
    ).run(c, WS, ASK.context, JSON.stringify(opts('Sales only', 'Sales and support'))).lastInsertRowid)
    return writePolicyAudit(getDb(), {
      workspace: WS, decisionId: d, objectiveId: c, loopId: null, agentSlug: 'setup-bot', action: 'trust_gate', mode: 'live',
      kind: 'direction', category: CAT, ownerUserId: OPERATOR, question: 'Which audience should the new monthly bot routine serve first?',
      text: 'Not asked …', outcome: 'settled', trustGateId: gateId,
    }) as number
  }
  async function openGate(): Promise<number> {
    process.env.CC_DECISION_TRUST_GATES = '1'
    streak('operator')
    const g = (await call('GET', '/api/decisions/trust-gates', { cookie: cookies.operator })).json.gates[0]
    expect((await call('POST', `/api/decisions/trust-gates/${g.id}/accept`, { cookie: cookies.operator })).status).toBe(200)
    return g.id
  }

  it('flag', async () => {
    const id = await openGate()
    const row = settled(id)
    expect((await call('POST', `/api/decisions/policy-audit/${row}/flag`, { cookie: cookies.operator, body: { note: 'wrong call' } })).status).toBe(200)
    expect(gates.getTrustGate(getDb(), id)).toMatchObject({ state: 'tightened', streak_count: 0 })
    expect(gates.getTrustGate(getDb(), id)?.tighten_reason).toMatch(/flag/i)
  })

  it('undo', async () => {
    const id = await openGate()
    const row = settled(id)
    const r = await call('POST', `/api/decisions/policy-audit/${row}/undo`, { cookie: cookies.operator })
    expect(r.status).toBe(200)
    expect(gates.getTrustGate(getDb(), id)).toMatchObject({ state: 'tightened', streak_count: 0 })
    expect(gates.getTrustGate(getDb(), id)?.tighten_reason).toMatch(/undo/i)
  })
})

describe('approve a merge decision in Needs you', () => {
  function mergeDecision(): number {
    const c = card({ pr: 31, status: 'review' })
    return Number(getDb().prepare(
      `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, context, question, options, recommended, recommended_why)
       VALUES (?, ?, 'setup-bot', 'worker', 'open', 'The PR is reviewed.', 'Should I merge PR #31 now?', ?, 'A', 'It is green.')`,
    ).run(c, WS, JSON.stringify(opts('Merge now', 'Wait a day'))).lastInsertRowid)
  }
  const sendFollowUp = vi.fn()
  const startMerge = vi.fn()
  const deps = () => ({
    getSessionState: () => 'review' as const,
    resolveSessionId: () => 'sess-1',
    recordInJsonl: () => {},
    enqueue: () => {},
    sendFollowUp,
    audit: () => {},
    broadcast: () => {},
    noteStart: () => {},
    defer: (fn: () => void) => fn(),
    approveMerge: planApprovedMerge,
    startMerge,
  })
  beforeEach(() => {
    sendFollowUp.mockClear()
    startMerge.mockClear()
  })

  it('switch on: the server starts the merge, the card is not restarted, nothing is deployed', async () => {
    process.env.CC_DECISION_APPROVE_MERGE = '1'
    __setDecisionApplyDeps(deps())
    const id = mergeDecision()
    const r = await call('POST', `/api/decisions/${id}/decide`, { cookie: cookies.operator, body: { choice: 'A' } })
    expect(r.status).toBe(200)
    expect(r.json.decision?.outcome ?? r.json.outcome).toBe('merging')
    expect(startMerge).toHaveBeenCalledTimes(1)
    expect(sendFollowUp).not.toHaveBeenCalled()
    const audit = getDb().prepare("SELECT action, outcome, pr_number FROM decision_policy_audit WHERE action = 'approved_merge'").get()
    expect(audit).toMatchObject({ action: 'approved_merge', outcome: 'merging', pr_number: 31 })
  })

  it('switch off: unchanged (no server merge)', async () => {
    __setDecisionApplyDeps(deps())
    const id = mergeDecision()
    const r = await call('POST', `/api/decisions/${id}/decide`, { cookie: cookies.operator, body: { choice: 'A' } })
    expect(r.status).toBe(200)
    expect(startMerge).not.toHaveBeenCalled()
    expect(getDb().prepare("SELECT 1 FROM decision_policy_audit WHERE action = 'approved_merge'").get()).toBeUndefined()
  })

  it('a member who is not an admin approving: no server merge', async () => {
    process.env.CC_DECISION_APPROVE_MERGE = '1'
    __setDecisionApplyDeps(deps())
    const id = mergeDecision()
    await call('POST', `/api/decisions/${id}/decide`, { cookie: cookies.sam, body: { choice: 'A' } })
    expect(startMerge).not.toHaveBeenCalled()
  })
})
