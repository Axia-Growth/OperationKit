// obj 901387 — the Bots page "Needs you" numbers over HTTP.
//
// Before: every card parked in `review` counted as "needs you", so a bot read
// "47 need you · 47 in review". Now the count is only cards a person has to act
// on, "N in review" stays a plain stage count, and the same rule drives the
// per-bot row / chat header (GET /agents/:slug/work), the header total
// (GET /bot-status) and the chat `board_briefing` "waiting on you" list.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import { needsYouNow, needsYouOnlyForReview } from '@operationkit/shared'

process.env.JWT_SECRET = 'test-secret-needs-you-review-xx'
const TMP_DB = path.join(os.tmpdir(), `cc-needs-you-review-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59949'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-you-review-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { setBotWorkspaces } = await import('../services/agent-chat/bot-workspaces.js')
const { raiseDecision, recordChoice } = await import('../services/decisions.js')
const { boardBriefing } = await import('../services/agent-chat/tools.js')
const { buildAttention } = await import('../lib/agent-control.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

let server: http.Server
let baseUrl: string

async function call(p: string) {
  const token = jwt.sign({ id: 1, username: 'user1', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, { headers: { Cookie: `token=${token}` } })
  return { status: res.status, json: (await res.json()) as Loose }
}

interface Spec {
  status: string
  bot?: string
  session_id?: string | null
  pr?: boolean
  verdict?: 'pass' | 'fail' | 'blocked' | null
  has_blockers?: number
  skip_ai_review?: number
  needs_secret?: string | null
}

let seq = 0
function card(s: Spec): number {
  seq += 1
  return Number(
    getDb()
      .prepare(
        `INSERT INTO objectives (title, agent_context, workspace, created_by, status, session_id, has_blockers, pr_url, pr_number,
           ai_review_verdict, skip_ai_review, needs_secret)
         VALUES (?, ?, 'ops', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `card ${seq}`,
        s.bot ?? 'cto',
        s.status,
        s.session_id ?? null,
        s.has_blockers ?? 0,
        s.pr ? `https://github.com/acme/repo/pull/${seq}` : null,
        s.pr ? seq : null,
        s.verdict ?? null,
        s.skip_ai_review ?? 0,
        s.needs_secret ?? null,
      ).lastInsertRowid,
  )
}

const briefing = {
  context: 'The importer is built and its pull request is open. Merging is the last step.',
  question: 'Should the importer pull request be merged today?',
  options: [
    { key: 'A', label: 'Merge today', pros: ['Ships now'], cons: ['No second look'], next: 'I merge it.' },
    { key: 'B', label: 'Hold', pros: ['More review time'], cons: ['Ships later'], next: 'I wait.' },
  ],
  recommended: 'A',
  recommended_why: 'Checks are green.',
}

const ids: Record<string, number> = {}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'user1', 'x', 'admin')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'Ops')`).run()
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (1, 'ops', 'admin')`).run()
  for (const [slug, name] of [['cto', 'CTO'], ['gtm', 'GTM']]) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You work.\n`)
    setBotWorkspaces(slug, ['ops'], 'test')
  }

  // In review, NOT the person's turn.
  ids.noAiReviewYet = card({ status: 'review', pr: true }) // PR open, no AI review has run (also how #901381 cards look)
  ids.aiReviewRunning = card({ status: 'ai_review', session_id: 'rev-1', pr: true })
  ids.workerOnBounce = card({ status: 'review', session_id: 'live-1', pr: true, verdict: 'fail' })
  ids.answered = card({ status: 'review', pr: true })
  // In review, the person's turn.
  ids.passed = card({ status: 'review', pr: true, verdict: 'pass' })
  ids.failedParked = card({ status: 'review', pr: true, verdict: 'fail' })
  ids.noPr = card({ status: 'review' })
  ids.openDecision = card({ status: 'review', pr: true })
  ids.secret = card({ status: 'review', pr: true, needs_secret: JSON.stringify([{ name: 'ACME_API_KEY', reason: 'call the vendor' }]) })
  // Not in review at all.
  ids.blocked = card({ status: 'working', session_id: 'live-2', has_blockers: 1 })
  ids.fine = card({ status: 'working', session_id: 'live-3' })
  // A second bot whose review cards all still wait on their AI review.
  ids.gtm1 = card({ status: 'review', bot: 'gtm', pr: true })
  ids.gtm2 = card({ status: 'review', bot: 'gtm', pr: true })

  const open = raiseDecision(db, { objective_id: ids.openDecision, workspace: 'ops', source: 'worker', briefing })
  if (!open.ok) throw new Error(open.errors.join('; '))
  const done = raiseDecision(db, { objective_id: ids.answered, workspace: 'ops', source: 'worker', briefing })
  if (!done.ok) throw new Error(done.errors.join('; '))
  recordChoice(db, done.decision.id, { choice: 'A', by: 'user:1' })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

describe('Bots page "Needs you" (obj 901387)', () => {
  it('per card: only cards a person has to act on are flagged', async () => {
    const r = await call('/agents/cto/work')
    expect(r.status).toBe(200)
    const all: Loose[] = [...r.json.groups.running, ...r.json.groups.review, ...r.json.groups.queued]
    const reasons = Object.fromEntries(all.map(c => [c.id, c.needs_you]))
    const stage = Object.fromEntries(all.map(c => [c.id, c.review_stage]))

    // a review card with no AI review yet: not counted
    expect(reasons[ids.noAiReviewYet]).toEqual([])
    expect(stage[ids.noAiReviewYet]).toBe('awaiting_ai_review')
    expect(reasons[ids.aiReviewRunning]).toEqual([])
    expect(reasons[ids.workerOnBounce]).toEqual([])
    expect(stage[ids.workerOnBounce]).toBe('agent_running')
    // an answered decision: not counted
    expect(reasons[ids.answered]).toEqual([])

    // obj 902432: on a bot's own card the review stage is the bots' — passed
    // (owner bot reviews it), parked fail (review retry), no PR (owner bot
    // accepts it). Shown as "bots handling", never counted as needs you.
    const bots = Object.fromEntries(all.map(c => [c.id, c.bots_handling]))
    expect(reasons[ids.passed]).toEqual([])
    expect(stage[ids.passed]).toBe('sign_off')
    expect(bots[ids.passed]).toBe('owner_bot_review')
    expect(reasons[ids.failedParked]).toEqual([])
    expect(bots[ids.failedParked]).toBe('review_retry')
    expect(reasons[ids.noPr]).toEqual([])
    expect(bots[ids.noPr]).toBe('owner_bot_review')
    expect(bots[ids.secret]).toBeNull()
    // an open, unanswered decision: counted
    expect(reasons[ids.openDecision]).toEqual(['decision'])
    // a secret a worker waits for, and a blocker waiting on the person: counted
    expect(reasons[ids.secret]).toEqual(['blocker'])
    expect(reasons[ids.blocked]).toEqual(['blocker'])
    expect(reasons[ids.fine]).toEqual([])
  })

  it('the row and chat header: "need you" and "in review" are two different numbers', async () => {
    const r = await call('/agents/cto/work')
    // 9 cards in the review stage; 2 of them (plus the blocked running card) need the person (obj 902432:
    // the passed / parked-fail / no-PR reviews are the owner bot's).
    expect(r.json.counts).toMatchObject({ running: 2, review: 9, needs_you: 3 })
    expect(r.json.line).toBe('3 need you · 2 running · 9 in review')
  })

  it('a bot whose review cards all wait on AI review needs nobody, and still shows them in review', async () => {
    const r = await call('/agents/gtm/work')
    expect(r.json.counts).toMatchObject({ review: 2, needs_you: 0 })
    expect(r.json.state).toBe('idle')
    expect(r.json.line).toBe('Idle · 2 in review')
  })

  // obj 902441: the bot chat header's ONE Needs-you chip leaves out cards that are
  // only "ready for review" (a passed AI review, or no AI review), so "4 need you"
  // and "1 needs you" can no longer sit side by side on one screen. Since obj 902432
  // a bot's own sign-offs are not in Needs you at all, so in a bot view review_only
  // stays false and needsYouNow equals needs_you; the rule still holds for a
  // person's own card (bot_owned false).
  it('splits Needs you into "ready for review" (review_only) and the rest (obj 902441)', async () => {
    const r = await call('/agents/cto/work')
    const all: Loose[] = [...r.json.groups.running, ...r.json.groups.review, ...r.json.groups.queued]
    const only = Object.fromEntries(all.map(c => [c.id, c.review_only]))
    for (const id of [ids.passed, ids.noPr, ids.failedParked, ids.openDecision, ids.secret, ids.blocked, ids.noAiReviewYet]) {
      expect(only[id]).toBe(false)
    }
    expect(r.json.counts).toMatchObject({ needs_you: 3, review_only: 0 })
    expect(needsYouNow(r.json.counts)).toBe(3)
    const status = await call('/bot-status')
    expect(status.json).toMatchObject({ needs_you_total: 3, review_only_total: 0 })
    expect(status.json.bots.gtm.counts.review_only).toBe(0)

    const base = { spent_usd: 0, ceiling_usd: null, bot_owned: false }
    expect(needsYouOnlyForReview({ ...base, status: 'review', ai_review_verdict: 'pass', has_pr: true })).toBe(true)
    expect(needsYouOnlyForReview({ ...base, status: 'review' })).toBe(true) // no_ai_review
    expect(needsYouOnlyForReview({ ...base, status: 'review', ai_review_verdict: 'fail', has_pr: true })).toBe(false)
    expect(needsYouOnlyForReview({ ...base, status: 'review', ai_review_verdict: 'pass', has_pr: true, open_decision: true })).toBe(false)
    expect(needsYouOnlyForReview({ ...base, status: 'review', ai_review_verdict: 'pass', has_pr: true, has_blockers: 1 })).toBe(false)
    expect(needsYouOnlyForReview({ ...base, status: 'review', ai_review_verdict: 'pass', has_pr: true, bot_owned: true })).toBe(false)
    expect(needsYouNow({ needs_you: 4, review_only: 3 })).toBe(1)
    expect(needsYouNow({ needs_you: 2 } as never)).toBe(2)
  })

  it('the header total uses the same rule', async () => {
    const r = await call('/bot-status')
    expect(r.json.needs_you_total).toBe(3)
    expect(r.json.bots.cto.counts.needs_you).toBe(3)
    expect(r.json.bots.gtm.counts.needs_you).toBe(0)
    expect(r.json.bots.gtm.counts.review).toBe(2)
  })

  it('answering the decision takes the card out of "needs you"', async () => {
    const db = getDb()
    const id = card({ status: 'review', pr: true })
    try {
      const raised = raiseDecision(db, { objective_id: id, workspace: 'ops', source: 'worker', briefing })
      if (!raised.ok) throw new Error('raise failed')
      expect((await call('/bot-status')).json.needs_you_total).toBe(4)
      recordChoice(db, raised.decision.id, { choice: 'B', by: 'user:1' })
      expect((await call('/bot-status')).json.needs_you_total).toBe(3)
    } finally {
      db.prepare('DELETE FROM decisions WHERE objective_id = ?').run(id)
      db.prepare('DELETE FROM objectives WHERE id = ?').run(id)
    }
  })

  it('board_briefing "waiting on you" lists the same review cards', () => {
    const brief = boardBriefing({ userId: 1, agent: { slug: 'cto' } } as Loose, { limit: 50 })
    const listed = new Set(brief.waiting_on_you.map((i: Loose) => i.id))
    for (const k of ['openDecision', 'secret', 'blocked']) expect(listed.has(ids[k]), k).toBe(true)
    // obj 902432: reviews the bots handle are not "waiting on you".
    for (const k of ['passed', 'failedParked', 'noPr', 'noAiReviewYet', 'aiReviewRunning', 'workerOnBounce', 'answered', 'gtm1', 'gtm2']) expect(listed.has(ids[k]), k).toBe(false)
  })

  it('the attention brief keeps real asks and leaves out the reviews the bots handle (obj 902432)', () => {
    const brief = buildAttention(getDb(), { id: 1, role: 'admin' }, { limit: 50 })
    const byId = Object.fromEntries(brief.items.map(i => [i.id, i]))
    // a bot's own passed / parked-fail / no-PR review is the owner bot's, not the person's
    expect(byId[ids.passed]).toBeUndefined()
    expect(byId[ids.failedParked]).toBeUndefined()
    expect(byId[ids.noPr]).toBeUndefined()
    expect(byId[ids.openDecision].kind).toBe('review')
    expect(byId[ids.openDecision].why).toMatch(/^Decision waiting on you/)
    expect(byId[ids.noAiReviewYet]).toBeUndefined()
    expect(brief.counts).toMatchObject({ needs_secret: 1, failed_review: 0, review: 1, blocked: 1 })
  })
})
