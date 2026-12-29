import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 902219 — decisions attach to loops (docs/design/LOOPS.md §7):
//   - POST /api/decisions takes loop_id; without objective_id it is a decision on
//     the loop as a whole; a card in a loop gets loop_id filled in by the server;
//   - the Needs You queue / count / history LEFT JOIN cards and loops, so a
//     loop-only decision shows (with its loop) to the people who may answer it;
//   - answering a loop-only decision delivers it to the loop's owner bot (no chat
//     post) and writes decision_answered on the loop; a card decision in a loop
//     takes its normal path and also writes decision_answered;
//   - stale rule: a loop-only decision is withdrawn when its loop is closed or dropped.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decisions-loops-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decisions-loops'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
// The loop's owner bot is an installed chat bot, so `cardOwnerBot` (the one ownership rule) resolves it.
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decisions-loops-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'dev'), { recursive: true })
fs.writeFileSync(path.join(TMP_AGENTS, 'dev', 'agent.yaml'), 'name: Dev\nsystem_prompt: You write code.\n')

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
const { mintSessionToken } = await import('../lib/session-trust.js')
const { raiseDecision, getDecision, decisionLog } = await import('../services/decisions.js')
const { sweepStaleDecisions, pendingWakeDecisions, staleReasonForLoopState } = await import('../services/decision-queue.js')
const { pendingAnswersFor } = await import('../services/decision-delivery.js')
const { STALE_REASONS } = await import('@operationkit/shared')

let server: http.Server
let base: string
const cookie = (id: number, username: string, role: string) =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
let admin: string // install admin
let asker: string // member who asked for the loop
let wsAdmin: string // admin of the loop's workspace (member role on the install)
let outsider: string // member of the workspace, not an admin there, did not ask
let stranger: string // not in the workspace at all

const briefing = {
  context: 'The knowledge base update is half done. The old notes are still in the vault and nobody reads them.',
  question: 'Should we also migrate the old notes?',
  options: [
    { label: 'Migrate them', pros: ['One place'], cons: ['Two more days'], next: 'I file a card to migrate them.' },
    { label: 'Leave them', pros: ['Done sooner'], cons: ['Old notes stay split'], next: 'I close that part out in the loop.' },
  ],
  recommended: 'B',
  recommended_why: 'Nobody has opened them this year.',
}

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

function card(extra: Record<string, unknown> = {}): number {
  const db = getDb()
  const r = db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', 'ws', 1, 'review')`)
    .run(`Card ${Math.random().toString(36).slice(2, 7)}`)
  const id = Number(r.lastInsertRowid)
  for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE objectives SET ${k} = ? WHERE id = ?`).run(v, id)
  return id
}

function loop(extra: { state?: string; owner_bot?: string; requested_by?: number | null; workspace?: string } = {}): number {
  return Number(getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, requested_by_user_id, state) VALUES (?, 'Knowledge base update', 'The KB is current', ?, 'manual', ?, ?)`,
  ).run(extra.workspace ?? 'ws', extra.owner_bot ?? 'dev', extra.requested_by === undefined ? 2 : extra.requested_by, extra.state ?? 'open').lastInsertRowid)
}

const link = (cardId: number, loopId: number) =>
  getDb().prepare("INSERT INTO loop_cards (objective_id, loop_id, linked_by) VALUES (?, ?, 'user:1')").run(cardId, loopId)
const setLoops = (v: '0' | '1') =>
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(v)
const events = (loopId: number) =>
  getDb().prepare('SELECT kind, actor_type, actor, objective_id, decision_id, body, meta FROM loop_events WHERE loop_id = ? ORDER BY id').all(loopId) as any[]
const setLoopState = (id: number, state: string) => getDb().prepare('UPDATE loops SET state = ? WHERE id = ?').run(state, id)

beforeAll(async () => {
  initDb()
  const db = getDb()
  const users: [number, string, string][] = [[1, 'operator', 'admin'], [2, 'asker', 'member'], [3, 'wsadmin', 'member'], [4, 'outsider', 'member'], [5, 'stranger', 'member']]
  for (const [id, name, role] of users) db.prepare('INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(id, name, 'x', role)
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ws', 'WS'), ('other', 'Other')").run()
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (2, 'ws', 'member'), (3, 'ws', 'admin'), (4, 'ws', 'member'), (5, 'other', 'member')").run()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  admin = cookie(1, 'operator', 'admin')
  asker = cookie(2, 'asker', 'member')
  wsAdmin = cookie(3, 'wsadmin', 'member')
  outsider = cookie(4, 'outsider', 'member')
  stranger = cookie(5, 'stranger', 'member')
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare("UPDATE decisions SET state = 'withdrawn', withdrawn_reason = 'test reset' WHERE state = 'open'").run()
  setLoops('1')
  sendFollowUp.mockClear()
})

describe('raising a decision on a loop', () => {
  it('is refused while loops are switched off (loops_enabled stays off until the UI cards ship)', async () => {
    setLoops('0')
    const l = loop()
    const r = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: l, ...briefing } })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('loops_disabled')
  })

  it('loop_id with no card = a decision on the loop as a whole; the loop timeline gets decision_raised', async () => {
    const l = loop()
    const r = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: l, ...briefing } })
    expect(r.status).toBe(201)
    expect(r.json.decision).toMatchObject({ objective_id: null, loop_id: l, workspace: 'ws', agent_slug: 'dev', state: 'open' })
    const ev = events(l)
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'decision_raised', actor_type: 'person', actor: '1', objective_id: null, decision_id: r.json.decision.id, body: briefing.question })
  })

  it('a loop-only raise supersedes nothing (a loop may carry several open questions)', async () => {
    const l = loop()
    const a = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: l, ...briefing } })
    const b = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: l, ...briefing, question: 'Second question?' } })
    expect(b.json.superseded).toEqual([])
    expect(getDecision(getDb(), a.json.decision.id)!.state).toBe('open')
  })

  it('a decision on a card in a loop gets loop_id filled in by the server; a wrong loop_id is refused', async () => {
    const l = loop()
    const c = card()
    link(c, l)
    const r = await call('POST', '/api/decisions', { cookie: admin, body: { objective_id: c, ...briefing } })
    expect(r.status).toBe(201)
    expect(r.json.decision).toMatchObject({ objective_id: c, loop_id: l })
    expect(events(l).at(-1)).toMatchObject({ kind: 'decision_raised', objective_id: c })
    const other = loop()
    const bad = await call('POST', '/api/decisions', { cookie: admin, body: { objective_id: c, loop_id: other, ...briefing } })
    expect(bad.status).toBe(409)
    expect(bad.json.code).toBe('card_not_in_loop')
    // A card in no loop stays as before: no loop_id.
    const plain = await call('POST', '/api/decisions', { cookie: admin, body: { objective_id: card(), ...briefing } })
    expect(plain.json.decision.loop_id).toBeNull()
  })

  it('a closed or dropped loop takes no new decision; a missing loop or one outside your workspaces is "not found"', async () => {
    const closed = loop({ state: 'closed' })
    const r = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: closed, ...briefing } })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('loop_not_active')
    expect((await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: 999999, ...briefing } })).status).toBe(404)
    const l = loop()
    expect((await call('POST', '/api/decisions', { cookie: stranger, body: { loop_id: l, ...briefing } })).status).toBe(404)
    // A plain member of the workspace may raise (the bot's key / a person who can see the loop).
    expect((await call('POST', '/api/decisions', { cookie: outsider, body: { loop_id: l, ...briefing } })).status).toBe(201)
  })

  it('no question or too few options is still the briefing 400', async () => {
    const l = loop()
    const r = await call('POST', '/api/decisions', { cookie: admin, body: { loop_id: l, question: '' } })
    expect(r.status).toBe(400)
    expect(r.json.errors.length).toBeGreaterThan(0)
  })

  it("a worker may raise on its own card's loop, or on a loop its card's bot owns; not on another loop", async () => {
    const l = loop({ owner_bot: 'dev' })
    const inLoop = card()
    link(inLoop, l)
    const token = mintSessionToken({ objectiveId: inLoop, workspace: 'ws', actingUserId: 1 })
    const ok = await call('POST', '/api/decisions', { headers: { 'X-CC-Session-Token': token }, body: { loop_id: l, ...briefing } })
    expect(ok.status).toBe(201)
    expect(ok.json.decision.source).toBe('worker')
    // A High Agency wake of the owner bot (its card is not linked, but its bot owns the loop).
    const wake = card({ agent_context: 'dev' })
    const wakeToken = mintSessionToken({ objectiveId: wake, workspace: 'ws', actingUserId: 1 })
    expect((await call('POST', '/api/decisions', { headers: { 'X-CC-Session-Token': wakeToken }, body: { loop_id: l, ...briefing } })).status).toBe(201)
    // Another card, another bot: the loop reads as not found.
    const unrelated = card({ agent_context: 'general' })
    const otherToken = mintSessionToken({ objectiveId: unrelated, workspace: 'ws', actingUserId: 1 })
    expect((await call('POST', '/api/decisions', { headers: { 'X-CC-Session-Token': otherToken }, body: { loop_id: l, ...briefing } })).status).toBe(404)
  })

  it('GET ?loop_id lists the loop’s decisions (loop-only and on its cards)', async () => {
    const l = loop()
    const c = card()
    link(c, l)
    raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    raiseDecision(getDb(), { objective_id: c, workspace: 'ws', source: 'worker', briefing })
    const r = await call('GET', `/api/decisions?loop_id=${l}`, { cookie: admin })
    expect(r.status).toBe(200)
    expect(r.json.decisions.map((d: any) => d.objective_id)).toEqual([c, null])
    expect((await call('GET', `/api/decisions?loop_id=${l}`, { cookie: stranger })).status).toBe(404)
  })
})

describe('the Needs You queue reads loop-only decisions too (LEFT JOIN)', () => {
  it('shows a loop-only decision with its loop and no card, to the people who may answer it', async () => {
    const l = loop({ requested_by: 2 })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    // obj 905148: the goal was started by the asker, so it is theirs; an install admin finds it under All.
    const q = await call('GET', '/api/decisions/queue?owner=all', { cookie: admin })
    const item = q.json.items.find((i: any) => i.decision.id === out.decision.id)
    expect(item).toMatchObject({ card: null, loop: { id: l, title: 'Knowledge base update', state: 'open', workspace: 'ws', owner_bot: 'dev' }, urgency: 'running' })
    const ids = async (c: string) => (await call('GET', '/api/decisions/queue', { cookie: c })).json.items.map((i: any) => i.decision.id)
    expect(await ids(asker)).toContain(out.decision.id) // the person who asked
    expect(await ids(admin)).not.toContain(out.decision.id) // not in the install admin's own (Mine) queue
    expect(await ids(wsAdmin)).not.toContain(out.decision.id) // a workspace admin: someone else started this goal
    expect(await ids(outsider)).not.toContain(out.decision.id) // a plain member
    expect(await ids(stranger)).not.toContain(out.decision.id)
    expect((await call('GET', '/api/decisions/queue/count', { cookie: asker })).json.count).toBe(1)
    expect((await call('GET', '/api/decisions/queue/count?workspace=ws&owner=all', { cookie: admin })).json.count).toBe(1)
    expect((await call('GET', '/api/decisions/queue/count?workspace=other&owner=all', { cookie: admin })).json.count).toBe(0)
  })

  it('a card decision in a loop carries the loop for the chip; card decisions outside loops are unchanged', async () => {
    const l = loop()
    const c = card()
    link(c, l)
    const d = raiseDecision(getDb(), { objective_id: c, workspace: 'ws', source: 'worker', briefing })
    const plainCard = card()
    const p = raiseDecision(getDb(), { objective_id: plainCard, workspace: 'ws', source: 'worker', briefing })
    if (!d.ok || !p.ok) throw new Error('raise failed')
    const items = (await call('GET', '/api/decisions/queue', { cookie: admin })).json.items
    expect(items.find((i: any) => i.decision.id === d.decision.id)).toMatchObject({ card: { id: c }, loop: { id: l } })
    expect(items.find((i: any) => i.decision.id === p.decision.id)).toMatchObject({ card: { id: plainCard }, loop: null })
  })

  it('a High Agency wake sees its own pending loop-only ask (with the loop title) so it does not ask twice', () => {
    const l = loop({ owner_bot: 'dev' })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    const pending = pendingWakeDecisions(getDb(), 'dev', 'ws').find(p => p.id === out.decision.id)
    expect(pending).toEqual({ id: out.decision.id, objective_id: null, loop_id: l, title: 'Knowledge base update', question: briefing.question })
  })
})

describe('answering a loop-only decision', () => {
  it('only the asker or a workspace admin (or an install admin) may answer it', async () => {
    const l = loop({ requested_by: 2 })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    expect((await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: outsider, body: { choice: 'B' } })).status).toBe(403)
    expect((await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: stranger, body: { choice: 'B' } })).status).toBe(403)
    const r = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: wsAdmin, body: { choice: 'B' } })
    expect(r.status).toBe(200)
  })

  it('goes to the loop owner bot (delivered), is written on the loop, and posts nothing to a chat', async () => {
    // The owner bot may work in the loop's workspace, so its loop wake can be queued (obj 902221).
    const { setBotWorkspaces } = await import('../services/agent-chat/bot-workspaces.js')
    setBotWorkspaces('dev', ['ws'], 'test')
    const l = loop({ owner_bot: 'dev', requested_by: 2 })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    const chatBefore = (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_messages').get() as { n: number }).n
    const r = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: asker, body: { choice: 'B' } })
    expect(r.status).toBe(200)
    expect(r.json.outcome).toBe('delivered')
    expect(r.json.outcome_text).toMatch(/went to Dev, which owns loop L-\d+/)
    expect(r.json.can_reopen).toBe(false)
    expect(r.json.decision.can_reopen).toBe(false)
    expect(r.json.objective).toBeNull()
    const row = getDb().prepare('SELECT delivered_to, delivered_user_id FROM decisions WHERE id = ?').get(out.decision.id)
    expect(row).toEqual({ delivered_to: 'dev', delivered_user_id: 2 })
    const answered = events(l).filter(e => e.kind === 'decision_answered')
    expect(answered).toHaveLength(1)
    expect(answered[0]).toMatchObject({ actor_type: 'person', actor: '2', objective_id: null, decision_id: out.decision.id })
    expect(JSON.parse(answered[0].meta)).toMatchObject({ outcome: 'delivered', chosen: 'B', scope: 'loop' })
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_messages').get() as { n: number }).n).toBe(chatBefore)
    expect(sendFollowUp).not.toHaveBeenCalled()
    // obj 902221 (docs/design/LOOPS.md §8.3): and it queues ONE loop wake for the owner bot,
    // about the loop as a whole (no card), acting for the person who answered.
    const wakes = getDb().prepare('SELECT slug, objective_id, loop_id, need_kind, user_id, source_event_id, status FROM bot_card_wakes WHERE loop_id = ?').all(l)
    expect(wakes).toEqual([{ slug: 'dev', objective_id: 0, loop_id: l, need_kind: 'loop_decision_answered', user_id: 2, source_event_id: out.decision.id, status: 'pending' }])
    // Reopen has no meaning without a card.
    const re = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: asker, body: { reopen: true } })
    expect(re.status).toBe(409)
    expect(re.json.code).toBe('decision_no_card')
  })

  it("the answer is handed to the owner bot's next session on a card in that loop, never to an unrelated card", () => {
    const l = loop({ owner_bot: 'dev' })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    getDb().prepare("UPDATE decisions SET state = 'decided', chosen = 'A', delivered_to = 'dev', delivered_at = datetime('now') WHERE id = ?").run(out.decision.id)
    const inLoop = card({ agent_context: 'dev' })
    link(inLoop, l)
    const unrelated = card({ agent_context: 'dev' })
    const ids = (target: number, routineId: number | null = null) =>
      pendingAnswersFor(getDb(), ['dev'], { objectiveId: target, workspace: 'ws', routineId }).map(d => d.id)
    expect(ids(inLoop)).toContain(out.decision.id)
    expect(ids(unrelated)).not.toContain(out.decision.id)
    // A job run (a High Agency wake) may take it.
    expect(ids(unrelated, 42)).toContain(out.decision.id)
  })

  it('a card decision in a loop keeps its own apply path and also writes decision_answered on the loop', async () => {
    const l = loop()
    const c = card({ status: 'review' })
    link(c, l)
    const out = raiseDecision(getDb(), { objective_id: c, workspace: 'ws', source: 'worker', briefing })
    if (!out.ok) throw new Error('raise failed')
    const r = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: admin, body: { choice: 'A' } })
    expect(r.status).toBe(200)
    expect(r.json.outcome).toBe('sent') // the card restarted, exactly as before
    const ev = events(l).filter(e => e.kind === 'decision_answered')
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ objective_id: c, decision_id: out.decision.id, actor: '1' })
    expect(JSON.parse(ev[0].meta)).toMatchObject({ outcome: 'sent', scope: 'card' })
  })
})

describe('stale rule: a loop-only decision leaves when its loop is closed or dropped', () => {
  it('the rule itself', () => {
    expect(staleReasonForLoopState('open')).toBeNull()
    expect(staleReasonForLoopState('review')).toBeNull()
    expect(staleReasonForLoopState('closed')).toBe(STALE_REASONS.loopClosed)
    expect(staleReasonForLoopState('dropped')).toBe(STALE_REASONS.loopDropped)
    expect(staleReasonForLoopState(null)).toBe(STALE_REASONS.loopMissing)
  })

  it('the sweep withdraws it with the plain reason; a loop in review keeps it', () => {
    const closing = loop()
    const reviewing = loop()
    const a = raiseDecision(getDb(), { loop_id: closing, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    const b = raiseDecision(getDb(), { loop_id: reviewing, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!a.ok || !b.ok) throw new Error('raise failed')
    setLoopState(closing, 'closed')
    setLoopState(reviewing, 'review')
    const res = sweepStaleDecisions(getDb())
    expect(res.clearedIds).toContain(a.decision.id)
    expect(getDecision(getDb(), a.decision.id)).toMatchObject({ state: 'withdrawn', withdrawn_reason: STALE_REASONS.loopClosed })
    expect(getDecision(getDb(), a.decision.id)!.thread.at(-1)!.body).toMatch(/Loop L-\d+ does not need an answer any more/)
    expect(getDecision(getDb(), b.decision.id)!.state).toBe('open')
  })

  it('the queue never shows it once the loop is dropped, and deciding it is a 409 decision_stale', async () => {
    const l = loop()
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    setLoopState(l, 'dropped')
    const r = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: admin, body: { choice: 'A' } })
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'decision_stale', reason: STALE_REASONS.loopDropped })
    const q = await call('GET', '/api/decisions/queue', { cookie: admin })
    expect(q.json.items.map((i: any) => i.decision.id)).not.toContain(out.decision.id)
  })

  it('card decisions keep the card rule even when the card is in a closed loop', () => {
    const l = loop()
    const c = card({ status: 'review' })
    link(c, l)
    const out = raiseDecision(getDb(), { objective_id: c, workspace: 'ws', source: 'worker', briefing })
    if (!out.ok) throw new Error('raise failed')
    setLoopState(l, 'closed')
    sweepStaleDecisions(getDb())
    expect(getDecision(getDb(), out.decision.id)!.state).toBe('open')
  })
})

describe('the decision log', () => {
  it('lists loop-only entries with loop_id, and a member sees them only if they may answer', async () => {
    const l = loop({ requested_by: 2 })
    const out = raiseDecision(getDb(), { loop_id: l, workspace: 'ws', source: 'bot', agent_slug: 'dev', briefing })
    if (!out.ok) throw new Error('raise failed')
    const entry = decisionLog(getDb(), { loop_id: l }).find(e => e.id === out.decision.id)
    expect(entry).toMatchObject({ objective_id: null, loop_id: l })
    const mine = (await call('GET', `/api/decisions/log?loop_id=${l}`, { cookie: asker })).json.entries.map((e: any) => e.id)
    expect(mine).toContain(out.decision.id)
    const theirs = (await call('GET', `/api/decisions/log?loop_id=${l}`, { cookie: outsider })).json.entries.map((e: any) => e.id)
    expect(theirs).not.toContain(out.decision.id)
  })
})
