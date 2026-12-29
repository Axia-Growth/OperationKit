import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 904838 — "Handled without asking": the read route is scoped to the
// viewer's workspaces, Flag / Undo are the owner's (row owner, workspace admin,
// install admin), browser only, and Undo raises a context settle again as a
// real open decision. A merged PR is never "undone" here.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-policy-audit-routes-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-policy-audit'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp: vi.fn((sid: string) => sid),
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { writePolicyAudit, getPolicyAudit } = await import('../services/decision-policy-audit.js')

let server: http.Server
let base: string
const cookies: Record<string, string> = {}
let bearerAdmin: string
const OPERATOR = 1 // install admin
const SAM = 2 // member of ws
const ANA = 3 // workspace admin of ws
const ZED = 4 // member of other only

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

function settledDecision(ws: string): { cardId: number; decisionId: number } {
  const db = getDb()
  const cardId = Number(db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', ?, 1, 'working')`)
    .run(`Card ${Math.random().toString(36).slice(2, 7)}`, ws).lastInsertRowid)
  const options = JSON.stringify([
    { key: 'A', label: 'CSV', pros: ['p'], cons: ['c'], next: 'I use CSV.' },
    { key: 'B', label: 'JSON', pros: ['p'], cons: ['c'], next: 'I use JSON.' },
  ])
  const decisionId = Number(db.prepare(
    `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, context, question, options, recommended, recommended_why, withdrawn_reason)
     VALUES (?, ?, 'worker-bot', 'worker', 'withdrawn', 'The export needs a format.', 'Which file format should the weekly export use?', ?, 'B', 'nested', 'Not asked: notes answer it')`,
  ).run(cardId, ws, options).lastInsertRowid)
  return { cardId, decisionId }
}

function row(ws: string, extra: Partial<{ action: 'covered_by_context' | 'auto_merge_safe_pr'; mode: 'live' | 'shadow'; outcome: string; owner: number | null }> = {}) {
  const { cardId, decisionId } = settledDecision(ws)
  return writePolicyAudit(getDb(), {
    workspace: ws, decisionId, objectiveId: cardId, loopId: null, agentSlug: 'worker-bot',
    action: extra.action ?? 'covered_by_context', mode: extra.mode ?? 'live', kind: null, category: 'other',
    ownerUserId: extra.owner ?? null, question: 'Which file format should the weekly export use?',
    citation: 'knowledge base: workspaces/ws/decisions/x.md — "always CSV"', text: 'Not asked …', outcome: extra.outcome ?? 'settled',
    repo: extra.action === 'auto_merge_safe_pr' ? 'acme/app' : null, prNumber: extra.action === 'auto_merge_safe_pr' ? 12 : null,
  }) as number
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(OPERATOR, 'operator', 'admin')
  ins.run(SAM, 'sam', 'member')
  ins.run(ANA, 'ana', 'member')
  ins.run(ZED, 'zed', 'member')
  const uw = db.prepare('INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, ?)')
  uw.run(SAM, 'ws', 'member')
  uw.run(ANA, 'ws', 'admin')
  uw.run(ZED, 'other', 'member')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const secret = process.env.JWT_SECRET as string
  for (const [id, name, role] of [[OPERATOR, 'operator', 'admin'], [SAM, 'sam', 'member'], [ANA, 'ana', 'member'], [ZED, 'zed', 'member']] as const) {
    cookies[name] = `token=${jwt.sign({ id, username: name, role }, secret, { expiresIn: '1h' })}`
  }
  bearerAdmin = `Bearer ${jwt.sign({ id: OPERATOR, username: 'operator', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare('DELETE FROM decision_policy_audit').run()
  getDb().prepare("DELETE FROM decisions").run()
})

describe('GET /api/decisions/policy-audit', () => {
  it('is scoped to the viewer\'s workspaces; another workspace is refused', async () => {
    const a = row('ws')
    const b = row('other')
    const operator = await call('GET', '/api/decisions/policy-audit', { cookie: cookies.operator })
    expect(operator.status).toBe(200)
    expect(operator.json.items.map((i: { id: number }) => i.id).sort()).toEqual([a, b].sort())
    expect(operator.json.switches).toEqual({ context_filter: 'off', auto_merge_safe: 'off' })
    const sam = await call('GET', '/api/decisions/policy-audit', { cookie: cookies.sam })
    expect(sam.json.items.map((i: { id: number }) => i.id)).toEqual([a])
    expect(sam.json.items[0]).toMatchObject({ can_flag: false, can_undo: false })
    expect((await call('GET', '/api/decisions/policy-audit?workspace=other', { cookie: cookies.sam })).status).toBe(403)
    const zed = await call('GET', '/api/decisions/policy-audit', { cookie: cookies.zed })
    expect(zed.json.items.map((i: { id: number }) => i.id)).toEqual([b])
    const ana = await call('GET', '/api/decisions/policy-audit?workspace=ws', { cookie: cookies.ana })
    expect(ana.json.items[0]).toMatchObject({ id: a, can_flag: true, can_undo: true })
  })

  it('is browser only (a bearer token is refused)', async () => {
    expect((await call('GET', '/api/decisions/policy-audit', { headers: { Authorization: bearerAdmin } })).status).toBe(403)
  })
})

describe('POST /api/decisions/policy-audit/:id/flag', () => {
  it('records flagged_by / flagged_at for the owner; a plain member is refused; another workspace is a 404', async () => {
    const a = row('ws')
    expect((await call('POST', `/api/decisions/policy-audit/${a}/flag`, { cookie: cookies.sam })).status).toBe(403)
    expect((await call('POST', `/api/decisions/policy-audit/${a}/flag`, { cookie: cookies.zed })).status).toBe(404)
    const ok = await call('POST', `/api/decisions/policy-audit/${a}/flag`, { cookie: cookies.ana })
    expect(ok.status).toBe(200)
    expect(ok.json.item).toMatchObject({ flagged_by: 'ana', can_flag: false })
    expect(getPolicyAudit(getDb(), a)?.flagged_at).toBeTruthy()
    // The row's own owner (Phase 1) may flag too.
    const owned = row('ws', { owner: SAM })
    expect((await call('POST', `/api/decisions/policy-audit/${owned}/flag`, { cookie: cookies.sam })).status).toBe(200)
    expect((await call('POST', `/api/decisions/policy-audit/${a}/flag`, { headers: { Authorization: bearerAdmin } })).status).toBe(403)
  })
})

describe('POST /api/decisions/policy-audit/:id/undo', () => {
  it('raises a context settle again as a real open decision, once', async () => {
    const a = row('ws')
    const r = await call('POST', `/api/decisions/policy-audit/${a}/undo`, { cookie: cookies.operator })
    expect(r.status).toBe(200)
    expect(r.json.decision_id).toBeTruthy()
    const d = getDb().prepare('SELECT state, question, context FROM decisions WHERE id = ?').get(r.json.decision_id) as { state: string; question: string; context: string }
    expect(d.state).toBe('open')
    expect(d.question).toBe('Which file format should the weekly export use?')
    expect(d.context).toContain('operator undid')
    expect(getPolicyAudit(getDb(), a)).toMatchObject({ reverted_by: 'operator', reopened_decision_id: r.json.decision_id })
    const again = await call('POST', `/api/decisions/policy-audit/${a}/undo`, { cookie: cookies.operator })
    expect(again.status).toBe(409)
    expect(again.json.code).toBe('already_undone')
  })

  it('a merged PR and a shadow row cannot be undone', async () => {
    const merged = row('ws', { action: 'auto_merge_safe_pr', outcome: 'merged' })
    const m = await call('POST', `/api/decisions/policy-audit/${merged}/undo`, { cookie: cookies.operator })
    expect(m.status).toBe(409)
    expect(m.json.code).toBe('merged_cannot_undo')
    const shadow = row('ws', { mode: 'shadow', outcome: 'would_settle' })
    expect((await call('POST', `/api/decisions/policy-audit/${shadow}/undo`, { cookie: cookies.operator })).json.code).toBe('shadow_row')
    expect((await call('POST', `/api/decisions/policy-audit/${shadow}/flag`, { cookie: cookies.operator })).status).toBe(200)
  })
})

describe('PUT /api/decisions/policy-audit/switches', () => {
  it('install admin in the browser only; off / shadow / on; logged as a setting change', async () => {
    expect((await call('PUT', '/api/decisions/policy-audit/switches', { cookie: cookies.ana, body: { context_filter: 'on' } })).status).toBe(403)
    expect((await call('PUT', '/api/decisions/policy-audit/switches', { headers: { Authorization: bearerAdmin }, body: { context_filter: 'on' } })).status).toBe(403)
    expect((await call('PUT', '/api/decisions/policy-audit/switches', { cookie: cookies.operator, body: { context_filter: 'maybe' } })).status).toBe(400)
    const r = await call('PUT', '/api/decisions/policy-audit/switches', { cookie: cookies.operator, body: { context_filter: 'shadow', auto_merge_safe: 'on' } })
    expect(r.status).toBe(200)
    expect(r.json.switches).toEqual({ context_filter: 'shadow', auto_merge_safe: 'on' })
    const logged = getDb().prepare("SELECT key, new_value FROM setting_changes WHERE key IN ('decision_context_filter_enabled', 'decision_auto_merge_safe_enabled') ORDER BY id").all()
    expect(logged).toEqual([
      { key: 'decision_context_filter_enabled', new_value: 'shadow' },
      { key: 'decision_auto_merge_safe_enabled', new_value: '1' },
    ])
    const off = await call('PUT', '/api/decisions/policy-audit/switches', { cookie: cookies.operator, body: { context_filter: 'off', auto_merge_safe: 'off' } })
    expect(off.json.switches).toEqual({ context_filter: 'off', auto_merge_safe: 'off' })
  })
})
