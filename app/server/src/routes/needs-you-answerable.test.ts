// obj 902452 — Needs you shows the actual decision, never just "Open card".
//
// Operator opened the Feed on loop L-5 and saw "Needs you 1 · #902433 … decision · Open card". The card
// had no question on it: it was in Needs you only because of its review stage (an accept-or-reopen
// state), so there was nothing to answer anywhere. End to end on a real initDb() database:
//   - a card in a loop with NO answerable decision (review stage of any verdict, a bare
//     needs_review job, a flagged decision with no question / options) is not Needs you: it is the
//     loop owner bot's ("Bots handling"), the loop does not read needs_you, it is not pinned, and
//     the Needs you stack does not list it;
//   - a card with an answerable decision IS Needs you and carries that decision's id
//     (`decision_ids`), even when the decision was raised before the card joined the loop (no
//     loop_id) — the loop page reads it by id and shows its question and buttons inline;
//   - answering it through the same decide route the card page uses takes it out of Needs you at once.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-you-answerable-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-needs-you-answerable'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { raiseDecision } = await import('../services/decisions.js')
const { listPagedLoopFeed } = await import('../services/loops/feed-page.js')
const { loopDetailFor } = await import('../services/loops/feed.js')
const { cardSignals, CARD_COLS } = await import('../services/agent-chat/bot-work.js')
type Viewer = Parameters<typeof listPagedLoopFeed>[1]
type Loose = any

const WS = 'opkit'
const ADMIN: Viewer = { userId: 1, role: 'admin', memberships: [], allow: null, bot: null }

let server: http.Server
let base: string
let adminCookie: string

const opt = (key: string, label: string, next: string) => ({ key, label, pros: ['clear'], cons: ['slower'], next })
const WHICH_APPROACH = {
  context: 'Two ways to show the reviewer result are open; both fit the week.',
  question: 'Which approach do we take for the review result?',
  options: [opt('A', 'Inline on the card', 'I build it inline.'), opt('B', 'A separate page', 'I build a page.')],
  recommended: 'A',
  recommended_why: 'One place to look.',
}

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { Cookie: adminCookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json()) as Loose }
}

function card(title: string, extra: Record<string, unknown> = {}): number {
  const db = getDb()
  // agent_context 'general' and no owner_bot: a card no bot owns by itself — like #902433's row.
  const id = Number(db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, assigned_user_id, status) VALUES (?, 'general', ?, 1, 1, 'working')`,
  ).run(title, WS).lastInsertRowid)
  for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE objectives SET ${k} = ? WHERE id = ?`).run(v, id)
  return id
}

function loop(title: string): number {
  const at = new Date().toISOString()
  return Number(getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
     VALUES (?, ?, ?, 'open', 'operation-kit-dev', 1, 'manual', ?, ?, ?)`,
  ).run(WS, title, `Goal of ${title}`, at, at, at).lastInsertRowid)
}
const link = (loopId: number, objectiveId: number) => getDb().prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(objectiveId, loopId)
const loopRow = (id: number) => getDb().prepare('SELECT * FROM loops WHERE id = ?').get(id) as Loose
const detail = (id: number) => loopDetailFor(getDb(), ADMIN, loopRow(id)) as Loose
const cardIn = (d: Loose, id: number) => (d.cards as Loose[]).find(c => c.id === id)

const ids: Record<string, number> = {}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')`).run()

  // The #902433 shape: a PR card parked in review with a verdict and nothing to answer.
  ids.reviewPass = card('A blocked reviewer-unverifiable AI review can be re-run (PR only)', {
    status: 'review', ai_review_verdict: 'pass', pr_url: 'https://github.com/acme/app/pull/1056', pr_number: 1056,
  })
  ids.reviewBlocked = card('Preview infra was down for the review', {
    status: 'review', ai_review_verdict: 'blocked', blocked_reason: 'preview-infra', pr_url: 'https://github.com/acme/app/pull/1057', pr_number: 1057,
  })
  ids.reviewNoPr = card('No PR: ready to accept or reopen', { status: 'review' })
  // A job that ended asking with only a bare note: the decision row is flagged incomplete.
  ids.bareJob = card('Nightly job that stopped with a note', { status: 'review', job_disposition: 'needs_review' })
  const bare = raiseDecision(db, { objective_id: ids.bareJob, workspace: WS, source: 'job_disposition', raw_note: 'Something looked off, please check.', allowIncomplete: true })
  if (!bare.ok) throw new Error(`bare raise failed: ${JSON.stringify(bare)}`)
  ids.bareDecision = bare.decision.id

  // A real, answerable decision, raised BEFORE the card joined the loop (so it has no loop_id).
  ids.real = card('Show the reviewer result', { status: 'working', session_id: 'cc-real-1' })
  const real = raiseDecision(db, { objective_id: ids.real, workspace: WS, source: 'worker', agent_slug: 'operation-kit-dev', briefing: WHICH_APPROACH as Loose })
  if (!real.ok) throw new Error(`raise failed: ${JSON.stringify(real)}`)
  ids.realDecision = real.decision.id

  ids.deadEndLoop = loop('A review blocked as reviewer-unverifiable is no longer a dead end')
  for (const k of ['reviewPass', 'reviewBlocked', 'reviewNoPr', 'bareJob']) link(ids.deadEndLoop, ids[k])
  ids.realLoop = loop('Reviewer result, inline')
  link(ids.realLoop, ids.real)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  adminCookie = `token=${jwt.sign({ id: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('a Needs-you item with no answerable decision goes back to the owner bot (obj 902452)', () => {
  it('the #902433 shape (review stage, no decision) is "Bots handling", not Needs you', () => {
    const d = detail(ids.deadEndLoop)
    for (const k of ['reviewPass', 'reviewBlocked', 'reviewNoPr']) {
      const c = cardIn(d, ids[k])
      expect(c.needs_you, k).toEqual([])
      expect(c.group, k).toBe('bots_handling')
      expect(c.bots_handling, k).toBe('owner_bot_review')
      expect(c.decision_ids, k).toEqual([])
    }
  })

  it('a bare needs_review (flagged, no question or options) is the owner bot\'s to brief', () => {
    const c = cardIn(detail(ids.deadEndLoop), ids.bareJob)
    expect(c.needs_you).toEqual([])
    expect(c.group).toBe('bots_handling')
    expect(c.bots_handling).toBe('briefing_pending')
  })

  it('the loop does not read Needs you, lists no decision, and is not pinned in the Feed', () => {
    const d = detail(ids.deadEndLoop)
    expect(d.display_status).not.toBe('needs_you')
    expect(d.decisions).toEqual([])
    expect(d.card_counts.needs_you).toBe(0)
    expect(d.card_counts.bots_handling).toBe(4)
    const feed = listPagedLoopFeed(getDb(), ADMIN, { workspace: WS })
    expect((feed.pinned ?? []).map(l => l.id)).not.toContain(ids.deadEndLoop)
  })

  it('the Needs you stack never lists the flagged bare note', async () => {
    const r = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    expect(r.status).toBe(200)
    const listed = (r.json.items as Loose[]).map(i => i.decision.id)
    expect(listed).not.toContain(ids.bareDecision)
    expect((r.json.items as Loose[]).map(i => i.card?.id)).not.toContain(ids.reviewPass)
  })

  it('cardSignals: a review stage on a card no bot owns still waits on that person outside a loop', () => {
    // Outside a loop there is no owner bot to hand it to, so the person's own card keeps its stage.
    const row = getDb().prepare(`SELECT ${CARD_COLS} FROM objectives WHERE id = ?`).get(ids.reviewNoPr) as Loose
    const own = cardSignals(getDb(), [row]).get(ids.reviewNoPr)!
    expect(own.needs_you).toEqual(['decision'])
    const asBot = cardSignals(getDb(), [row], { allBotOwned: true }).get(ids.reviewNoPr)!
    expect(asBot.needs_you).toEqual([])
    expect(asBot.bots_handling).toBe('owner_bot_review')
  })
})

describe('a card that needs a decision carries it, so it can be answered inline (obj 902452)', () => {
  it('the card is Needs you with decision_ids, and the loop lists the decision though it has no loop_id', () => {
    const d = detail(ids.realLoop)
    const c = cardIn(d, ids.real)
    expect(c.needs_you).toEqual(['decision'])
    expect(c.group).toBe('needs_you')
    expect(c.decision_ids).toEqual([ids.realDecision])
    expect((d.decisions as Loose[]).map(x => x.id)).toEqual([ids.realDecision])
    expect(d.display_status).toBe('needs_you')
  })

  it('GET /api/decisions/:id returns the question and options the inline row renders', async () => {
    const r = await call('GET', `/api/decisions/${ids.realDecision}`)
    expect(r.status).toBe(200)
    expect(r.json.decision.briefing.question).toBe(WHICH_APPROACH.question)
    expect(r.json.decision.briefing.options.map((o: Loose) => o.key)).toEqual(['A', 'B'])
  })

  it('answering through the card page\'s decide route takes it out of Needs you at once', async () => {
    const r = await call('POST', `/api/decisions/${ids.realDecision}/decide`, { choice: 'A' })
    expect(r.status).toBe(200)
    expect(r.json.decision.state).toBe('decided')
    const d = detail(ids.realLoop)
    const c = cardIn(d, ids.real)
    expect(c.needs_you).toEqual([])
    expect(c.decision_ids).toEqual([])
    expect(d.decisions).toEqual([])
    expect(d.display_status).not.toBe('needs_you')
    const q = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    expect((q.json.items as Loose[]).map(i => i.decision.id)).not.toContain(ids.realDecision)
  })
})
