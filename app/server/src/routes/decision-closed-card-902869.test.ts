// obj 902869 — Needs you never shows a decision whose card is closed AND whose
// answer is already delivered, and an open ask on a closed card is labelled.
//
// What the admin saw: decision #492, raised on a High Agency wake card that had
// already gone to done. He answered it; the decision read state = decided,
// outcome = delivered ("no reopen needed"), yet the Needs you detail still
// showed it with "Reopen and apply" / "Leave it closed". The server told the
// page `can_reopen: true` for a delivered answer, and the page holds an answer
// that offers a reopen on screen until a button is pressed.
//
// These tests pin the server half:
//   - a decided + delivered decision on a done card is in neither the Needs you
//     list (GET /queue) nor the badge (GET /queue/count), and the decide
//     response / GET /:id never offer a reopen for it;
//   - an OPEN decision on a done card stays in the list, marked `closed` with
//     the owner bot the answer goes to, and answering it delivers the answer
//     without reopening the card.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-902869-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902869'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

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
const { getDecision, raiseDecision } = await import('../services/decisions.js')
const { listDecisionQueue, decisionQueueCount, decisionQueueIds, listDecidedHistory } = await import('../services/decision-queue.js')
const { closedCardLine } = await import('@operationkit/shared')

let server: http.Server
let base: string
let adminCookie: string

const BOT = 'operation-kit-dev'
const WS = 'ws'

const briefing = {
  context: 'The fix is merged on main and the checks passed. Deploying it is the last step.',
  question: 'Should the fix go live today?',
  options: [
    { label: 'Go live today', pros: ['The fix reaches people now'], cons: ['No second look'], next: 'I note it on the loop and carry on.' },
    { label: 'Wait a day', pros: ['Time for a second look'], cons: ['The bug stays a day longer'], next: 'I check again tomorrow.' },
  ],
  recommended: 'A',
  recommended_why: 'The checks passed and the change is small.',
}

async function call(method: string, url: string, opts: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

/** A High Agency wake card the bot worked that already went to done, having ended by asking. */
function closedWake(): number {
  const r = getDb()
    .prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status, routine_id, job_disposition) VALUES ('Operation Kit Dev: High Agency wake', ?, ?, 1, 'done', ?, 'needs_review')`)
    .run(BOT, WS, 700000 + Math.floor(Math.random() * 1e6))
  return Number(r.lastInsertRowid)
}

function raise(objectiveId: number): number {
  const out = raiseDecision(getDb(), { objective_id: objectiveId, workspace: WS, source: 'job_disposition', agent_slug: BOT, briefing })
  if (!out.ok) throw new Error(`raise failed: ${out.errors.join('; ')}`)
  return out.decision.id
}

const viewer = { id: 1, role: 'admin' }
const cardStatus = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const queue = async () => (await call('GET', `/api/decisions/queue?workspace=${WS}`, { cookie: adminCookie })).json as { items: Array<{ decision: { id: number }; card: { id: number; status: string; closed?: boolean; answer_to?: string | null } | null }>; count: number }
const badge = async () => (await call('GET', `/api/decisions/queue/count?workspace=${WS}`, { cookie: adminCookie })).json as { count: number; ids: number[]; decisions_count: number }

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  // High Agency on is what makes the bot's slug a card owner (cardOwnerBot).
  db.prepare(`INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, run_as_user_id) VALUES (?, 1, 4, ?, 1)`).run(BOT, WS)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  adminCookie = `token=${jwt.sign({ id: 1, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
})

describe('c1. an answered-and-delivered decision on a closed card is not in Needs you', () => {
  it('leaves the list and the badge the moment it is answered, and stays out', async () => {
    const card = closedWake()
    const other = closedWake()
    const d = raise(card)
    const stillOpen = raise(other)

    // Before: both are real, open questions.
    const before = await queue()
    expect(before.items.map(i => i.decision.id)).toEqual(expect.arrayContaining([d, stillOpen]))
    const badgeBefore = await badge()
    expect(badgeBefore.ids).toEqual(expect.arrayContaining([d, stillOpen]))

    const r = await call('POST', `/api/decisions/${d}/decide`, { cookie: adminCookie, body: { choice: 'A' } })
    expect(r.status).toBe(200)
    expect(r.json.outcome).toBe('delivered')

    // The exact state the admin's example was in.
    const row = getDecision(getDb(), d)!
    expect(row).toMatchObject({ state: 'decided', outcome: 'delivered', delivered_to: BOT })
    expect(cardStatus(card)).toBe('done')

    // The list (route and service).
    const after = await queue()
    expect(after.items.map(i => i.decision.id)).not.toContain(d)
    expect(after.items.map(i => i.decision.id)).toContain(stillOpen)
    expect(after.count).toBe(before.count - 1)
    expect(listDecisionQueue(getDb(), viewer, { workspace: WS }).map(i => i.decision.id)).not.toContain(d)

    // The badge (route and service).
    const badgeAfter = await badge()
    expect(badgeAfter.ids).not.toContain(d)
    expect(badgeAfter.ids).toContain(stillOpen)
    expect(badgeAfter.decisions_count).toBe(badgeBefore.decisions_count - 1)
    expect(badgeAfter.count).toBe(badgeBefore.count - 1)
    expect(decisionQueueIds(getDb(), viewer, { workspace: WS })).not.toContain(d)
    expect(decisionQueueCount(getDb(), viewer, { workspace: WS })).toBe(badgeAfter.decisions_count)
  })

  it('a decided + delivered row written straight into the table (the live rows as they are today) is not listed or counted', async () => {
    const card = closedWake()
    const d = raise(card)
    getDb()
      .prepare("UPDATE decisions SET state = 'decided', chosen = 'A', decided_by = 'operator', decided_at = datetime('now'), outcome = 'delivered', outcome_text = 'x', delivered_to = ?, delivered_at = datetime('now') WHERE id = ?")
      .run(BOT, d)
    expect((await queue()).items.map(i => i.decision.id)).not.toContain(d)
    expect((await badge()).ids).not.toContain(d)
  })
})

describe('c2. a delivered answer never offers "Reopen and apply"', () => {
  it('the decide response, GET /:id and the history all say can_reopen = false', async () => {
    const card = closedWake()
    const d = raise(card)
    const r = await call('POST', `/api/decisions/${d}/decide`, { cookie: adminCookie, body: { choice: 'A' } })
    expect(r.json.outcome).toBe('delivered')
    expect(r.json.can_reopen).toBe(false)
    expect(r.json.decision.can_reopen).toBe(false)
    expect(r.json.outcome_text).toContain('no reopen needed')
    expect(r.json.outcome_text).not.toMatch(/Press Reopen and apply/)

    const got = await call('GET', `/api/decisions/${d}`, { cookie: adminCookie })
    expect(got.json.decision.can_reopen).toBe(false)

    const hist = listDecidedHistory(getDb(), viewer, { workspace: WS }).find(i => i.decision.id === d)
    expect(hist?.decision.can_reopen).toBe(false)
  })

  it('nothing sent (card_done: no bot owns the card) still offers the reopen', async () => {
    const id = Number(getDb().prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status, routine_id, job_disposition) VALUES ('Plain job', 'general', ?, 1, 'done', 4343, 'needs_review')`).run(WS).lastInsertRowid)
    const out = raiseDecision(getDb(), { objective_id: id, workspace: WS, source: 'job_disposition', briefing })
    if (!out.ok) throw new Error('raise failed')
    const r = await call('POST', `/api/decisions/${out.decision.id}/decide`, { cookie: adminCookie, body: { choice: 'A' } })
    expect(r.json.outcome).toBe('card_done')
    expect(r.json.can_reopen).toBe(true)
    expect(r.json.decision.can_reopen).toBe(true)
  })
})

describe('c3. an open decision on a closed card stays, labelled, and its answer goes to the bot without a reopen', () => {
  it('is listed with closed = true and the owner bot the answer goes to', async () => {
    const card = closedWake()
    const d = raise(card)
    const item = (await queue()).items.find(i => i.decision.id === d)
    expect(item).toBeTruthy()
    expect(item!.card).toMatchObject({ id: card, status: 'done', closed: true, answer_to: 'Operation Kit Dev' })
    expect(closedCardLine(item!.card)).toBe('Card closed. Still waiting on your answer; it goes to Operation Kit Dev.')
    expect((await badge()).ids).toContain(d)
  })

  it('a card that is still open carries no closed label', async () => {
    const id = Number(getDb().prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('Live card', ?, ?, 1, 'review')`).run(BOT, WS).lastInsertRowid)
    const d = raise(id)
    const item = (await queue()).items.find(i => i.decision.id === d)
    expect(item!.card!.closed).toBeUndefined()
    expect(closedCardLine(item!.card)).toBeNull()
  })

  it('answering it delivers the answer to the bot, leaves the card done, and offers no reopen', async () => {
    const card = closedWake()
    const d = raise(card)
    const r = await call('POST', `/api/decisions/${d}/decide`, { cookie: adminCookie, body: { choice: 'B' } })
    expect(r.status).toBe(200)
    expect(r.json.outcome).toBe('delivered')
    expect(r.json.can_reopen).toBe(false)
    expect(r.json.decision).toMatchObject({ state: 'decided', chosen: 'B', delivered_to: BOT })
    // Not reopened, and no card session was restarted.
    expect(cardStatus(card)).toBe('done')
    await new Promise(res => setTimeout(res, 30))
    expect(sendFollowUp).not.toHaveBeenCalled()
    // The answer is in the bot's chat for the person who decided.
    const chat = getDb().prepare("SELECT agent_slug, content FROM agent_chat_messages WHERE meta LIKE '%decision_delivered%' ORDER BY id DESC").get() as { agent_slug: string; content: string }
    expect(chat.agent_slug).toBe(BOT)
    expect(chat.content).toBe(`Decision #${d} answered: Wait a day (card #${card})`)
    expect((await queue()).items.map(i => i.decision.id)).not.toContain(d)
  })
})
