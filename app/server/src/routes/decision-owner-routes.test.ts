import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import Database from 'better-sqlite3'

// obj 904837 — Decision inbox Phase 1/3: org-chart ownership routing.
//   resolver (match order, hard floor, fallback, invalid owner) · raise-time
//   assignment · Needs you filter per viewer · owner-only answering with a
//   logged admin override · escalation once, never answering · the owner-routes
//   API permissions · the switch off = today's behaviour · multiplayer on/off
//   gives the same result · additive migration.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-routing-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-routing'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp,
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => 'review',
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { raiseDecision, getDecision } = await import('../services/decisions.js')
const { listDecisionQueue, decisionQueueCount } = await import('../services/decision-queue.js')
const routing = await import('../services/decision-routing.js')
const { initDecisionRoutingSchema } = await import('../db/schema/decision-routing.js')

let server: http.Server
let base: string
const cookies: Record<string, string> = {}
let bearerAdmin: string

const WS = 'ws'
const OPERATOR = 1 // install admin
const SAM = 2 // member of ws
const ANA = 3 // workspace admin of ws (install role member)
const BOT = 4 // agent identity, member of ws
const ZED = 5 // member of another workspace only
const LEE = 6 // member of ws

function brief(question: string) {
  return {
    context: 'We are deciding how to proceed on this card. The choice changes what the worker does next.',
    question,
    options: [
      { label: 'Go ahead', pros: ['Faster'], cons: ['Less checking'], next: 'I do it now.' },
      { label: 'Hold', pros: ['Safer'], cons: ['Slower'], next: 'I wait for you.' },
    ],
    recommended: 'A',
    recommended_why: 'It is the faster path.',
  }
}
const DIRECTION_Q = 'Should we drop the onboarding feature and change direction?'
const MONEY_Q = 'Should we spend $400 on the ad test?'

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

function card(createdBy = OPERATOR): number {
  const db = getDb()
  const r = db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', ?, ?, 'working')`)
    .run(`Routing card ${Math.random().toString(36).slice(2, 8)}`, WS, createdBy)
  const id = Number(r.lastInsertRowid)
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES (?, ?, datetime('now','-1 hour'), datetime('now','-50 minutes'))`)
    .run(`cc-${id}-1`, id)
  return id
}

function raiseOn(objectiveId: number, question: string) {
  const out = raiseDecision(getDb(), { objective_id: objectiveId, workspace: WS, source: 'owner', briefing: brief(question) })
  if (!out.ok) throw new Error(`raise failed: ${JSON.stringify(out)}`)
  return out.decision
}

function setFlag(key: string, value: string | null) {
  const db = getDb()
  if (value == null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function clearRoutes() {
  getDb().prepare('DELETE FROM decision_owner_routes').run()
}

function addRoute(match_type: 'kind' | 'category', match_value: string, owner: number, extra: { hours?: number | null; to?: number | null } = {}) {
  getDb().prepare(
    `INSERT INTO decision_owner_routes (workspace, match_type, match_value, owner_user_id, escalate_after_hours, escalate_to_user_id, created_by) VALUES (?, ?, ?, ?, ?, ?, 1)`,
  ).run(WS, match_type, match_value, owner, extra.hours ?? null, extra.to ?? null)
}

const ids = (items: Array<{ decision: { id: number } }>) => items.map(i => i.decision.id)

beforeAll(async () => {
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(OPERATOR, 'operator', 'admin')
  ins.run(SAM, 'sam', 'member')
  ins.run(ANA, 'ana', 'member')
  ins.run(BOT, 'agent:helper', 'member')
  ins.run(ZED, 'zed', 'member')
  ins.run(LEE, 'lee', 'member')
  db.prepare("UPDATE users SET kind = 'agent' WHERE id = ?").run(BOT)
  const uw = db.prepare('INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, ?)')
  uw.run(SAM, WS, 'member')
  uw.run(ANA, WS, 'admin')
  uw.run(BOT, WS, 'member')
  uw.run(ZED, 'other', 'member')
  uw.run(LEE, WS, 'member')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const secret = process.env.JWT_SECRET as string
  for (const [id, name, role] of [[OPERATOR, 'operator', 'admin'], [SAM, 'sam', 'member'], [ANA, 'ana', 'member'], [ZED, 'zed', 'member'], [LEE, 'lee', 'member']] as const) {
    cookies[name] = `token=${jwt.sign({ id, username: name, role }, secret, { expiresIn: '1h' })}`
  }
  bearerAdmin = `Bearer ${jwt.sign({ id: OPERATOR, username: 'operator', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
  clearRoutes()
  setFlag('decision_routing_enabled', '1')
  setFlag('multiplayer_agents_enabled', null)
})

describe('classifyDecision — the kinds and categories routes match on', () => {
  it('reads the kind with the gate rule and the category with the digest rule', () => {
    expect(routing.classifyDecision(brief(MONEY_Q)).kind).toBe('money')
    expect(routing.classifyDecision(brief(DIRECTION_Q))).toEqual({ kind: 'direction', category: 'other' })
    expect(routing.classifyDecision(brief('Should we deploy main now?'))).toMatchObject({ kind: 'deploy', category: 'deploy' })
  })
})

describe('resolveDecisionOwner', () => {
  const db = () => getDb()

  it('a workspace with no routes falls back (owner NULL), even for a floor kind', () => {
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'direction', category: 'other' })).toMatchObject({ owner_user_id: null, source: 'fallback' })
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'money', category: 'run_limits' })).toMatchObject({ owner_user_id: null, source: 'fallback' })
  })

  it('a kind route beats a category route', () => {
    addRoute('kind', 'direction', SAM)
    addRoute('category', 'other', LEE)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'direction', category: 'other' })).toMatchObject({ owner_user_id: SAM, source: 'route' })
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'sign_in', category: 'other' })).toMatchObject({ owner_user_id: LEE, source: 'route' })
    expect(routing.resolveDecisionOwner(db(), WS, { kind: null, category: 'timing' })).toMatchObject({ owner_user_id: null, source: 'fallback' })
  })

  it('floor kinds and categories go to the workspace admin unless a route names that exact floor', () => {
    addRoute('category', 'run_limits', LEE)
    // money is a floor kind: a category route on the same decision does NOT delegate it.
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'money', category: 'run_limits' })).toMatchObject({ owner_user_id: ANA, source: 'floor' })
    // outbound_message is a floor category.
    expect(routing.resolveDecisionOwner(db(), WS, { kind: null, category: 'outbound_message' })).toMatchObject({ owner_user_id: ANA, source: 'floor' })
    for (const k of ['money', 'legal', 'deploy', 'destructive'] as const) {
      expect(routing.resolveDecisionOwner(db(), WS, { kind: k, category: 'other' }).source).toBe('floor')
    }
    // An explicit delegation of the floor kind to a named person.
    addRoute('kind', 'money', SAM)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'money', category: 'run_limits' })).toMatchObject({ owner_user_id: SAM, source: 'route' })
    addRoute('category', 'outbound_message', LEE)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: null, category: 'outbound_message' })).toMatchObject({ owner_user_id: LEE, source: 'route' })
  })

  it('the workspace admin falls back to the first install admin when the workspace has none', () => {
    getDb().prepare("INSERT INTO decision_owner_routes (workspace, match_type, match_value, owner_user_id) VALUES ('solo', 'kind', 'direction', 1)").run()
    expect(routing.resolveDecisionOwner(db(), 'solo', { kind: 'legal', category: 'other' })).toMatchObject({ owner_user_id: OPERATOR, source: 'floor' })
  })

  it('an invalid owner (an agent identity, a non-member, a deleted user) is skipped, never guessed', () => {
    addRoute('kind', 'direction', BOT)
    addRoute('category', 'other', ZED)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'direction', category: 'other' })).toMatchObject({ owner_user_id: null, source: 'fallback' })
    clearRoutes()
    addRoute('kind', 'direction', 999)
    addRoute('category', 'other', LEE)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'direction', category: 'other' })).toMatchObject({ owner_user_id: LEE })
    // A floor delegated to an agent identity stays with the workspace admin.
    addRoute('kind', 'money', BOT)
    expect(routing.resolveDecisionOwner(db(), WS, { kind: 'money', category: 'other' })).toMatchObject({ owner_user_id: ANA, source: 'floor' })
  })

  it('validateOwnerRoute refuses an agent, an outsider and an unknown kind', () => {
    expect(routing.validateOwnerRoute(db(), WS, { match_type: 'kind', match_value: 'direction', owner_user_id: BOT })).toMatchObject({ ok: false, code: 'bad_owner' })
    expect(routing.validateOwnerRoute(db(), WS, { match_type: 'kind', match_value: 'direction', owner_user_id: ZED })).toMatchObject({ ok: false, code: 'bad_owner' })
    expect(routing.validateOwnerRoute(db(), WS, { match_type: 'kind', match_value: 'lunch', owner_user_id: SAM })).toMatchObject({ ok: false, code: 'bad_match_value' })
    expect(routing.validateOwnerRoute(db(), WS, { match_type: 'kind', match_value: 'direction', owner_user_id: SAM, escalate_to_user_id: BOT })).toMatchObject({ ok: false, code: 'bad_escalate_to' })
    expect(routing.validateOwnerRoute(db(), WS, { match_type: 'category', match_value: 'deploy', owner_user_id: OPERATOR, escalate_after_hours: 4 })).toMatchObject({ ok: true })
  })

  it('gives the same answer with multiplayer agents off and on', () => {
    addRoute('kind', 'direction', SAM)
    const cases = [{ kind: 'direction', category: 'other' }, { kind: 'money', category: 'run_limits' }, { kind: null, category: 'timing' }] as const
    setFlag('multiplayer_agents_enabled', '0')
    const off = cases.map(c => routing.resolveDecisionOwner(db(), WS, c))
    setFlag('multiplayer_agents_enabled', '1')
    const on = cases.map(c => routing.resolveDecisionOwner(db(), WS, c))
    expect(on).toEqual(off)
  })
})

describe('routing switched off = today exactly', () => {
  it('assigns nothing, adds no owner to the view, and the queue is the old one', async () => {
    setFlag('decision_routing_enabled', null)
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(), DIRECTION_Q)
    expect(d).not.toHaveProperty('owner')
    const row = getDb().prepare('SELECT owner_user_id, owner_source FROM decisions WHERE id = ?').get(d.id)
    // obj 905164: no ROUTED owner (sam is not asked). The row carries only the
    // human owner stamped at creation (here the card's starter), which adds no
    // owner to the view and changes neither the queue nor who may answer.
    expect(row).toEqual({ owner_user_id: OPERATOR, owner_source: 'starter' })
    // sam is neither card owner nor admin: not in sam's queue, and sam cannot answer.
    expect(ids(listDecisionQueue(getDb(), { id: SAM, role: 'member' }))).not.toContain(d.id)
    expect(ids(listDecisionQueue(getDb(), { id: OPERATOR, role: 'admin' }))).toContain(d.id)
    const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: cookies.sam, body: { choice: 'A' } })
    expect(r.status).toBe(403)
  })
})

describe('routing on: assignment, the queue filter and who may answer', () => {
  it('assigns the mapped owner at raise time and shows it on the decision', () => {
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(), DIRECTION_Q)
    expect(d.owner).toMatchObject({ user_id: SAM, username: 'sam', source: 'route', escalated_at: null })
    const floor = raiseOn(card(), MONEY_Q)
    expect(floor.owner).toMatchObject({ user_id: ANA, source: 'floor' })
  })

  it('a workspace with routing on but no routes keeps the fallback (no owner)', () => {
    const d = raiseOn(card(), DIRECTION_Q)
    expect(d.owner).toBeUndefined()
    // obj 905164: no routed owner; the source is the creation stamp (the card's starter), never a route.
    expect(getDb().prepare('SELECT owner_source FROM decisions WHERE id = ?').get(d.id)).toEqual({ owner_source: 'starter' })
  })

  it('open rows raised before a route existed get an owner lazily on the next queue read', () => {
    const d = raiseOn(card(), DIRECTION_Q)
    expect(getDecision(getDb(), d.id)?.owner).toBeUndefined()
    addRoute('kind', 'direction', SAM)
    expect(ids(listDecisionQueue(getDb(), { id: SAM, role: 'member' }))).toContain(d.id)
    expect(getDecision(getDb(), d.id)?.owner?.user_id).toBe(SAM)
  })

  it('filters Needs you per viewer and the count matches the list', () => {
    addRoute('kind', 'direction', SAM)
    const samOwns = raiseOn(card(OPERATOR), DIRECTION_Q)
    const leeCard = card(LEE)
    const unowned = raiseOn(leeCard, 'Which subject line should we pick for the batch?')
    // Lee owns the card of an unowned decision: sees it as today; sam's decision on operator's card is sam's.
    const db = getDb()
    const sam = ids(listDecisionQueue(db, { id: SAM, role: 'member' }))
    const lee = ids(listDecisionQueue(db, { id: LEE, role: 'member' }))
    const zed = ids(listDecisionQueue(db, { id: ZED, role: 'member' }))
    expect(sam).toContain(samOwns.id)
    expect(sam).not.toContain(unowned.id)
    expect(lee).toContain(unowned.id)
    expect(lee).not.toContain(samOwns.id)
    expect(zed).toEqual([])
    // Admin (obj 905148): Mine = asked of them, or nobody asked and it is on their own card;
    // sam was asked for the one on operator's card and the other is on lee's card. All = everything.
    const mikes = raiseOn(card(OPERATOR), 'Which subject line should we pick for the second batch?')
    const mine = ids(listDecisionQueue(db, { id: OPERATOR, role: 'admin' }))
    const all = ids(listDecisionQueue(db, { id: OPERATOR, role: 'admin', ownerScope: 'all' }))
    expect(mine).toContain(mikes.id)
    expect(mine).not.toContain(unowned.id)
    expect(mine).not.toContain(samOwns.id)
    expect(all).toEqual(expect.arrayContaining([unowned.id, samOwns.id]))
    expect(decisionQueueCount(db, { id: SAM, role: 'member' })).toBe(sam.length)
    expect(decisionQueueCount(db, { id: OPERATOR, role: 'admin' })).toBe(mine.length)
    expect(decisionQueueCount(db, { id: OPERATOR, role: 'admin', ownerScope: 'all' })).toBe(all.length)
  })

  it('the HTTP queue honours ?owner=all for an admin and the count counts only what the viewer sees', async () => {
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(OPERATOR), DIRECTION_Q)
    const mine = await call('GET', '/api/decisions/queue', { cookie: cookies.operator })
    const all = await call('GET', '/api/decisions/queue?owner=all', { cookie: cookies.operator })
    expect(mine.json.items.map((i: any) => i.decision.id)).not.toContain(d.id)
    expect(all.json.items.map((i: any) => i.decision.id)).toContain(d.id)
    const samQ = await call('GET', '/api/decisions/queue', { cookie: cookies.sam })
    const samC = await call('GET', '/api/decisions/queue/count', { cookie: cookies.sam })
    expect(samQ.json.items.map((i: any) => i.decision.id)).toContain(d.id)
    expect(samC.json.ids).toEqual(expect.arrayContaining([d.id]))
    expect(samC.json.decisions_count).toBe(samQ.json.items.length)
  })

  it('same queue for each viewer with multiplayer agents off and on', () => {
    addRoute('kind', 'direction', SAM)
    raiseOn(card(OPERATOR), DIRECTION_Q)
    const viewers = [{ id: SAM, role: 'member' }, { id: LEE, role: 'member' }, { id: OPERATOR, role: 'admin' }]
    setFlag('multiplayer_agents_enabled', '0')
    const off = viewers.map(v => ids(listDecisionQueue(getDb(), v)))
    setFlag('multiplayer_agents_enabled', '1')
    const on = viewers.map(v => ids(listDecisionQueue(getDb(), v)))
    expect(on).toEqual(off)
  })

  it('a member owner answers; another member (even the card owner, even a workspace admin) cannot', async () => {
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(LEE), DIRECTION_Q)
    expect((await call('POST', `/api/decisions/${d.id}/decide`, { cookie: cookies.lee, body: { choice: 'A' } })).status).toBe(403)
    expect((await call('POST', `/api/decisions/${d.id}/decide`, { cookie: cookies.ana, body: { choice: 'A' } })).status).toBe(403)
    const ok = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: cookies.sam, body: { choice: 'A' } })
    expect(ok.status).toBe(200)
    expect(ok.json.decision).toMatchObject({ state: 'decided', chosen: 'A', decided_by: 'sam' })
    const overrides = getDb().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE metadata LIKE '%decision_owner_override%' AND metadata LIKE ?").get(`%"decision_id":${d.id}%`) as { n: number }
    expect(overrides.n).toBe(0)
  })

  it('an install admin may answer someone else\u2019s decision, and the override is logged', async () => {
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(LEE), DIRECTION_Q)
    const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: cookies.operator, body: { choice: 'B' } })
    expect(r.status).toBe(200)
    const thread = getDecision(getDb(), d.id)!.thread.map(m => m.body)
    expect(thread.some(b => /Admin override: operator answered this decision, which is owned by sam/.test(b))).toBe(true)
    const row = getDb().prepare("SELECT metadata FROM activity_log WHERE metadata LIKE '%decision_owner_override%' AND metadata LIKE ?").get(`%"decision_id":${d.id}%`) as { metadata: string }
    expect(JSON.parse(row.metadata)).toMatchObject({ kind: 'decision_owner_override', by: 'operator', owner_user_id: SAM })
  })
})

describe('escalation', () => {
  it('moves an overdue owned decision once, writes a system line, and never answers it', () => {
    addRoute('kind', 'direction', SAM, { hours: 2, to: LEE })
    const d = raiseOn(card(), DIRECTION_Q)
    const db = getDb()
    const assigned = Date.parse(`${(db.prepare('SELECT owner_assigned_at AS t FROM decisions WHERE id = ?').get(d.id) as { t: string }).t.replace(' ', 'T')}Z`)
    expect(routing.escalateOverdueDecisions(db, assigned + 60 * 60_000)).toEqual([])
    expect(routing.escalateOverdueDecisions(db, assigned + 3 * 3_600_000)).toEqual([d.id])
    const after = getDecision(db, d.id)!
    expect(after.state).toBe('open')
    expect(after.chosen).toBeNull()
    expect(after.owner).toMatchObject({ user_id: LEE, source: 'escalated' })
    expect(after.owner?.escalated_at).toBeTruthy()
    // Once only.
    expect(routing.escalateOverdueDecisions(db, assigned + 30 * 3_600_000)).toEqual([])
    const lines = after.thread.filter(m => /^Escalated:/.test(m.body))
    expect(lines).toHaveLength(1)
    expect(lines[0].body).toMatch(/moved from sam to lee/)
    expect(lines[0].body).toMatch(/Nothing was answered or sent/)
    // Lee now sees it; sam no longer does.
    expect(ids(listDecisionQueue(db, { id: LEE, role: 'member' }))).toContain(d.id)
    expect(ids(listDecisionQueue(db, { id: SAM, role: 'member' }))).not.toContain(d.id)
  })

  it('no escalation person = the workspace admin; never-escalate routes and answered decisions are left alone', async () => {
    addRoute('kind', 'direction', SAM, { hours: 1 })
    addRoute('category', 'timing', LEE)
    const d = raiseOn(card(), DIRECTION_Q)
    const answered = raiseOn(card(), DIRECTION_Q)
    expect((await call('POST', `/api/decisions/${answered.id}/decide`, { cookie: cookies.sam, body: { choice: 'A' } })).status).toBe(200)
    const timing = raiseOn(card(), 'When should we run the batch, today or next week?')
    const later = Date.now() + 5 * 3_600_000
    expect(routing.escalateOverdueDecisions(getDb(), later)).toEqual([d.id])
    expect(getDecision(getDb(), d.id)!.owner).toMatchObject({ user_id: ANA, source: 'escalated' })
    expect(getDecision(getDb(), timing.id)!.owner?.source).not.toBe('escalated')
    expect(getDecision(getDb(), answered.id)!.state).toBe('decided')
  })

  it('does nothing while routing is off', () => {
    addRoute('kind', 'direction', SAM, { hours: 1 })
    const d = raiseOn(card(), DIRECTION_Q)
    setFlag('decision_routing_enabled', '0')
    expect(routing.escalateOverdueDecisions(getDb(), Date.now() + 10 * 3_600_000)).toEqual([])
    setFlag('decision_routing_enabled', '1')
    expect(getDecision(getDb(), d.id)!.owner?.source).toBe('route')
  })
})

describe('owner-routes API', () => {
  it('a workspace admin or install admin in the browser only', async () => {
    expect((await call('GET', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.sam })).status).toBe(403)
    expect((await call('GET', `/api/decisions/owner-routes?workspace=${WS}`, { headers: { Authorization: bearerAdmin } })).status).toBe(403)
    expect((await call('GET', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.zed })).status).toBe(403)
    expect((await call('GET', '/api/decisions/owner-routes', { cookie: cookies.operator })).status).toBe(400)
    const ana = await call('GET', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.ana })
    expect(ana.status).toBe(200)
    expect(ana.json).toMatchObject({ enabled: true, can_toggle: false, workspace: WS, routes: [] })
    expect(ana.json.floor).toMatchObject({ kinds: ['money', 'legal', 'deploy', 'destructive'], categories: ['deploy', 'outbound_message'], admin_user_id: ANA })
    const people = ana.json.people.map((p: any) => p.id)
    expect(people).toEqual(expect.arrayContaining([OPERATOR, SAM, ANA, LEE]))
    expect(people).not.toContain(BOT)
    expect(people).not.toContain(ZED)
  })

  it('PUT upserts a route, refuses an agent owner, DELETE removes it and frees its open decisions', async () => {
    const bad = await call('PUT', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.ana, body: { match_type: 'kind', match_value: 'direction', owner_user_id: BOT } })
    expect(bad.status).toBe(400)
    expect(bad.json.code).toBe('bad_owner')
    expect((await call('PUT', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.sam, body: { match_type: 'kind', match_value: 'direction', owner_user_id: SAM } })).status).toBe(403)
    const put = await call('PUT', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.ana, body: { match_type: 'kind', match_value: 'direction', owner_user_id: SAM, escalate_after_hours: 4 } })
    expect(put.status).toBe(200)
    expect(put.json.route).toMatchObject({ match_type: 'kind', match_value: 'direction', owner_user_id: SAM, owner_name: 'sam', escalate_after_hours: 4 })
    const again = await call('PUT', `/api/decisions/owner-routes?workspace=${WS}`, { cookie: cookies.ana, body: { match_type: 'kind', match_value: 'direction', owner_user_id: LEE } })
    expect(again.json.route.id).toBe(put.json.route.id)
    expect(again.json.route).toMatchObject({ owner_user_id: LEE, escalate_after_hours: null })
    const d = raiseOn(card(), DIRECTION_Q)
    expect(d.owner?.user_id).toBe(LEE)
    const del = await call('DELETE', `/api/decisions/owner-routes?workspace=${WS}&id=${put.json.route.id}`, { cookie: cookies.ana })
    expect(del.status).toBe(200)
    expect(getDecision(getDb(), d.id)!.owner).toBeUndefined()
    expect((await call('DELETE', `/api/decisions/owner-routes?workspace=${WS}&id=${put.json.route.id}`, { cookie: cookies.ana })).status).toBe(404)
  })

  it('only an install admin in the browser flips the switch, and it is recorded', async () => {
    expect((await call('PUT', '/api/decisions/owner-routes/enabled', { cookie: cookies.ana, body: { enabled: false } })).status).toBe(403)
    expect((await call('PUT', '/api/decisions/owner-routes/enabled', { headers: { Authorization: bearerAdmin }, body: { enabled: false } })).status).toBe(403)
    const r = await call('PUT', '/api/decisions/owner-routes/enabled', { cookie: cookies.operator, body: { enabled: false } })
    expect(r.json).toEqual({ enabled: false })
    const change = getDb().prepare("SELECT old_value, new_value, actor FROM setting_changes WHERE key = 'decision_routing_enabled' ORDER BY id DESC LIMIT 1").get()
    expect(change).toEqual({ old_value: '1', new_value: '0', actor: 'operator' })
  })
})

describe('migration', () => {
  it('adds the owner columns and the routes table additively, keeping rows, and is idempotent', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, objective_id INTEGER, loop_id INTEGER, workspace TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open')`)
    db.prepare("INSERT INTO decisions (objective_id, workspace, question) VALUES (7, 'ws', 'Keep me?')").run()
    initDecisionRoutingSchema(db)
    const cols = (db.prepare('PRAGMA table_info(decisions)').all() as { name: string; notnull: number; dflt_value: unknown }[])
    for (const c of ['owner_user_id', 'owner_source', 'owner_assigned_at', 'owner_route_id', 'escalated_at']) {
      const col = cols.find(x => x.name === c)
      expect(col, c).toBeTruthy()
      expect(col!.notnull).toBe(0)
    }
    expect(db.prepare('SELECT objective_id, question, owner_user_id FROM decisions').all()).toEqual([{ objective_id: 7, question: 'Keep me?', owner_user_id: null }])
    const version = Number(db.pragma('schema_version', { simple: true }))
    initDecisionRoutingSchema(db)
    expect(Number(db.pragma('schema_version', { simple: true }))).toBe(version)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'decision_owner_routes'").get()).toBeTruthy()
    db.close()
  })
})

describe('ownerAnswerRule (also used by the board:decide key path)', () => {
  it('unrouted when off or unowned; owner / override / denied when owned', () => {
    addRoute('kind', 'direction', SAM)
    const d = raiseOn(card(), DIRECTION_Q)
    const db = getDb()
    expect(routing.ownerAnswerRule(db, d.id, { id: SAM, role: 'member' })).toBe('owner')
    expect(routing.ownerAnswerRule(db, d.id, { id: OPERATOR, role: 'admin' })).toBe('override')
    expect(routing.ownerAnswerRule(db, d.id, { id: LEE, role: 'member' })).toBe('denied')
    setFlag('decision_routing_enabled', '0')
    expect(routing.ownerAnswerRule(db, d.id, { id: LEE, role: 'member' })).toBe('unrouted')
  })
})
