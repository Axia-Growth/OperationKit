// obj 902432 — Needs you is for real decisions only; tooling hiccups stay in Feed as bots handling.
//
// End to end on a real initDb() database:
//   - the Needs you stack (GET /api/decisions/queue) and its badge (GET /api/decisions/queue/count)
//     list a pending decision of EVERY real kind — money, legal, direction, a sign-in only a person
//     can do, a destructive step, a deploy — and the count equals the list (regression vs #901387);
//   - a card in the #902416 shape (review, ai_review_verdict blocked, blocked_reason
//     reviewer-unverifiable, previously handed to admin) and a CI-cost / push-batch warning are NOT
//     in the stack or the count, even when an ask was raised for them;
//   - the same card is still in Feed (the loop feed and the loop page), counted and grouped as
//     "bots handling", and its loop is not pinned and does not read Needs you;
//   - a loop with a real decision is still pinned and reads Needs you.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-you-real-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-needs-you-real'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { raiseDecision } = await import('../services/decisions.js')
const { pushBatchNote } = await import('../lib/push-batching.js')
const { listPagedLoopFeed } = await import('../services/loops/feed-page.js')
const { loopDetailFor, loopSummaryCounts } = await import('../services/loops/feed.js')
type Viewer = Parameters<typeof listPagedLoopFeed>[1]
type Loose = any

const WS = 'opkit'
const BOT = 'Operation Kit Dev'
const ADMIN: Viewer = { userId: 1, role: 'admin', memberships: [], allow: null, bot: null }

let server: http.Server
let base: string
let adminCookie: string

const opt = (key: string, label: string, next: string) => ({ key, label, pros: ['clear'], cons: ['slower'], next })

/** A genuine pending decision of each kind Operator listed. Every one must stay in Needs you. */
const REAL_DECISIONS: Record<string, Record<string, unknown>> = {
  money: {
    context: 'The lead list needs a paid scraping plan to finish. The free tier stops at 1,000 rows.',
    question: 'Do we upgrade to the $49/month scraping plan?',
    options: [opt('A', 'Upgrade', 'I upgrade and finish the list today.'), opt('B', 'Stay on free', 'I stop at 1,000 rows.')],
  },
  legal: {
    context: 'The data vendor sent their terms for the weekly feed.',
    question: 'Do we sign the vendor contract as written?',
    options: [opt('A', 'Sign it', 'I send it back signed.'), opt('B', 'Ask for changes', 'I list the clauses to change.')],
  },
  direction: {
    context: 'Two ways to build the importer are open; both fit the week.',
    question: 'Which approach do we take for the importer?',
    options: [opt('A', 'Batch import', 'I build the nightly batch.'), opt('B', 'Live sync', 'I build the webhook sync.')],
  },
  sign_in: {
    context: 'Google needs a person to finish the OAuth consent screen before the connector can read mail.',
    question: 'Can you sign in to Google to finish the connector?',
    options: [opt('A', 'Sign in now', 'You sign in; I verify the connector.'), opt('B', 'Later', 'I park the card.')],
  },
  destructive: {
    context: 'The old lead table holds 4,000 rows nobody has touched in a year.',
    question: 'Should I delete the 4,000 stale leads permanently?',
    options: [opt('A', 'Delete them', 'I delete them and report the count.'), opt('B', 'Keep them', 'I leave the table as is.')],
  },
  deploy: {
    context: 'PR 1060 is merged to main and the checks on main are green.',
    question: 'Do we deploy it to production tonight?',
    options: [opt('A', 'Deploy tonight', 'You type deploy in the chat; Dev runs it.'), opt('B', 'Wait for Monday', 'I hold it until Monday.')],
  },
}

/** The ask a bot raised on #902416 after the reviewer sandbox had no vitest. Not a real decision. */
const UNVERIFIABLE_ASK = {
  context: 'Card #902416 is in review. The AI reviewer could not run vitest in its sandbox (command not found), so the review was recorded blocked (reviewer-unverifiable). CI is green on the same commit.',
  question: 'How should the review of PR 1053 continue?',
  options: [opt('A', 'Re-run the review', 'I re-run the review once the sandbox has vitest.'), opt('B', 'Use the green CI as evidence', 'I attach the same-commit CI run to the review.')],
}

async function call(method: string, url: string) {
  const res = await fetch(`${base}${url}`, { method, headers: { Cookie: adminCookie } })
  return { status: res.status, json: (await res.json()) as Loose }
}

function card(title: string, extra: Record<string, unknown> = {}): number {
  const db = getDb()
  const id = Number(db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, assigned_user_id, status) VALUES (?, 'general', ?, 1, 1, 'working')`,
  ).run(title, WS).lastInsertRowid)
  for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE objectives SET ${k} = ? WHERE id = ?`).run(v, id)
  return id
}

function raise(objectiveId: number, briefing: Record<string, unknown>, source: 'worker' | 'bot' = 'worker'): number {
  const r = raiseDecision(getDb(), { objective_id: objectiveId, workspace: WS, source, agent_slug: 'operation-kit-dev', briefing: { recommended: 'A', recommended_why: 'It keeps the week on plan.', ...briefing } as Loose })
  if (!r.ok) throw new Error(`raise failed: ${JSON.stringify(r)}`)
  return r.decision.id
}

function loop(title: string): number {
  const at = new Date().toISOString()
  return Number(getDb().prepare(
    `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
     VALUES (?, ?, ?, 'open', 'operation-kit-dev', 1, 'manual', ?, ?, ?)`,
  ).run(WS, title, `Goal of ${title}`, at, at, at).lastInsertRowid)
}
const link = (loopId: number, objectiveId: number) => getDb().prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(objectiveId, loopId)

const ids: Record<string, number> = {}
const decisionIds: Record<string, number> = {}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')`).run()

  // One card + one pending decision per real kind.
  for (const [kind, briefing] of Object.entries(REAL_DECISIONS)) {
    ids[kind] = card(`Real ${kind} card`)
    decisionIds[kind] = raise(ids[kind], briefing)
  }

  // #902416 shape: a bot's PR card, reviewer could not verify it, parked in review, handed to admin.
  ids.unverifiable = card('A wake can check its own pending asks (PR only)', {
    status: 'review', owner_bot: BOT, ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable',
    pr_url: 'https://github.com/acme/command-center/pull/1053', pr_number: 1053, create_pr: 1,
  })
  decisionIds.unverifiable = raise(ids.unverifiable, UNVERIFIABLE_ASK, 'bot')

  // A worker that pushed twice: the CI-cost note (obj 902431), raised (by mistake) as an ask.
  ids.pushWarning = card('Worker that pushed twice', { status: 'working', session_id: 'cc-push-1', owner_bot: BOT })
  const warning = pushBatchNote(2)
  if (!warning) throw new Error('pushBatchNote(2) returned null: two pushes must produce the CI-cost note')
  decisionIds.pushWarning = raise(ids.pushWarning, {
    context: warning,
    question: 'Should the worker batch its pushes?',
    options: [opt('A', 'Yes, push once', 'The worker pushes once at the end.'), opt('B', 'Leave it', 'Nothing changes.')],
  })

  // Feed: the #902416 card's loop, and a loop that needs a real (money) decision.
  ids.hiccupLoop = loop('Wake asks and Full access')
  link(ids.hiccupLoop, ids.unverifiable)
  link(ids.hiccupLoop, ids.pushWarning)
  ids.moneyLoop = loop('Finish the lead list')
  link(ids.moneyLoop, ids.money)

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

describe('Needs you lists real decisions only (obj 902432)', () => {
  it.each(Object.keys(REAL_DECISIONS))('a pending %s decision is still in Needs you', async kind => {
    const r = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    expect(r.status).toBe(200)
    const listed = (r.json.items as Loose[]).map(i => i.decision.id)
    expect(listed).toContain(decisionIds[kind])
  })

  it('the #902416 card (reviewer-unverifiable) is not in the Needs you list', async () => {
    const r = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    const cards = (r.json.items as Loose[]).map(i => i.card?.id)
    expect(cards).not.toContain(ids.unverifiable)
    expect((r.json.items as Loose[]).map(i => i.decision.id)).not.toContain(decisionIds.unverifiable)
  })

  it('a CI-cost / push-batch warning never appears in Needs you', async () => {
    const r = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    expect((r.json.items as Loose[]).map(i => i.decision.id)).not.toContain(decisionIds.pushWarning)
    expect(JSON.stringify(r.json)).not.toMatch(/CI cost/)
  })

  it('the Needs you count matches the filtered list (6 real decisions, no hiccups)', async () => {
    const list = await call('GET', `/api/decisions/queue?workspace=${WS}`)
    const count = await call('GET', `/api/decisions/queue/count?workspace=${WS}`)
    expect(count.status).toBe(200)
    expect(list.json.items).toHaveLength(6)
    expect(count.json.count).toBe(list.json.items.length)
    // and the same with no workspace filter
    const all = await call('GET', '/api/decisions/queue')
    const allCount = await call('GET', '/api/decisions/queue/count')
    expect(allCount.json.count).toBe(all.json.items.length)
  })

  it('the hiccup asks are still stored and open: hidden from the stack, not withdrawn or lost', () => {
    const rows = getDb().prepare('SELECT id, state FROM decisions WHERE id IN (?, ?)').all(decisionIds.unverifiable, decisionIds.pushWarning) as Loose[]
    expect(rows.map(r => r.state)).toEqual(['open', 'open'])
  })
})

describe('Feed shows them as bots handling, never hidden (obj 902432)', () => {
  it('the #902416 card is in its loop on the Feed, grouped "bots handling", and the loop does not need you', () => {
    const feed = listPagedLoopFeed(getDb(), ADMIN, { workspace: WS })
    const pinnedIds = (feed.pinned ?? []).map(l => l.id)
    expect(pinnedIds).not.toContain(ids.hiccupLoop)
    const row = feed.loops.find(l => l.id === ids.hiccupLoop) as Loose
    expect(row).toBeTruthy()
    expect(row.display_status).toBe('working')
    expect(row.card_counts.needs_you).toBe(0)
    expect(row.card_counts.bots_handling).toBe(2)
    expect(row.card_counts.total).toBe(2)

    const loopRow = getDb().prepare('SELECT * FROM loops WHERE id = ?').get(ids.hiccupLoop) as Loose
    const detail = loopDetailFor(getDb(), ADMIN, loopRow) as Loose
    const c = (detail.cards as Loose[]).find(x => x.id === ids.unverifiable)
    expect(c).toMatchObject({ group: 'bots_handling', bots_handling: 'reviewer_unverifiable', needs_you: [] })
    const push = (detail.cards as Loose[]).find(x => x.id === ids.pushWarning)
    expect(push).toMatchObject({ group: 'bots_handling', bots_handling: 'ci_cost_warning', needs_you: [] })
    expect(detail.decisions).toEqual([])
  })

  it('a loop with a real decision is still pinned and reads Needs you', () => {
    const feed = listPagedLoopFeed(getDb(), ADMIN, { workspace: WS })
    const pinned = (feed.pinned ?? []).find(l => l.id === ids.moneyLoop) as Loose
    expect(pinned).toBeTruthy()
    expect(pinned.display_status).toBe('needs_you')
    expect(pinned.decision?.id).toBe(decisionIds.money)
  })

  it('the Feed summary counts the money loop as needing you and the hiccup loop as working', () => {
    const s = loopSummaryCounts(getDb(), ADMIN, WS)
    expect(s.counts.needs_you).toBe(1)
    expect(s.counts.working).toBe(1)
  })
})
