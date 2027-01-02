// obj 904931 — ONE Needs-you count for every surface.
//
// Known data in two workspaces, read through the real routes on a real initDb()
// database:
//   - GET /api/needs-you/count is the one source: {total, parts: {decisions,
//     cards, goals}}; total is always the sum of the three parts.
//   - GET /api/decisions/queue/count (the address the badge used) answers the
//     same total and parts: no surface has a number of its own.
//   - ?part=<p> returns exactly parts[p] rows, each of the right kind.
//   - An answered decision, a delivered decision and a closed card are not counted.
//   - Workspaces do not mix: A + B = all, and no row of A shows under B.
//   - A card is counted once (a card with an open decision is a decision, never
//     also a sign-off), and a bot still working a review card is not a sign-off.
//   - A member is only asked to close goals they may close.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import type { NeedsYouCountResponse, NeedsYouPart } from '@operationkit/shared'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-one-needs-you-count-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-one-needs-you-count-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
const AGENTS = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: needsYouRouter } = await import('./needs-you.js')
const { setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { raiseDecision, recordChoice, setOutcome } = await import('../services/decisions.js')

const A = 'operationkit'
const B = 'your-org'
const ADMIN = 1
const MEMBER = 2 // member of A (sees every card there), not of B

let server: http.Server
let base: string
const id: Record<string, number> = {}

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(
    path.join(AGENTS, slug, 'agent.md'),
    `---\nname: ${name}\nslug: ${slug}\ndescription: ${name}\navatar: ${slug.slice(0, 2).toUpperCase()}\ncolour: blue\nversion: 1.0.0\nauthor: test\nknowledge_folders: []\ntools: []\n---\nPrompt.\n`,
  )
}

const cookie = (userId: number) => ({
  Cookie: `token=${jwt.sign({ id: userId, username: `user${userId}`, role: userId === ADMIN ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`,
})

async function get(url: string, as = ADMIN): Promise<NeedsYouCountResponse> {
  const res = await fetch(`${base}${url}`, { headers: cookie(as) })
  expect(res.status).toBe(200)
  return (await res.json()) as NeedsYouCountResponse
}

function card(o: {
  title: string
  workspace: string
  status?: string
  bot?: string | null
  session?: string | null
  verdict?: string | null
  needsSecret?: string | null
  parent?: number | null
  routine?: number | null
}): number {
  return Number(
    getDb().prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id,
                               owner_bot, agent_context, session_id, ai_review_verdict, needs_secret, parent_id, routine_id, origin, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, ?, 'general', ?, ?, ?, ?, ?, 'manual', datetime('now'))`,
    ).run(o.title, o.workspace, o.status ?? 'review', ADMIN, ADMIN, o.bot ?? null, o.session ?? null, o.verdict ?? null, o.needsSecret ?? null, o.parent ?? null, o.routine ?? null).lastInsertRowid,
  )
}

function loop(o: { title: string; workspace: string; state: 'open' | 'review' | 'closed'; requestedBy?: number; unstick?: string | null }): number {
  return Number(
    getDb().prepare(
      `INSERT INTO loops (workspace, title, goal, owner_bot, state, origin_kind, requested_by_user_id, unstick_stage, last_activity_at, updated_at)
       VALUES (?, ?, 'goal', 'operation-kit-dev', ?, 'chat', ?, ?, datetime('now'), datetime('now'))`,
    ).run(o.workspace, o.title, o.state, o.requestedBy ?? ADMIN, o.unstick ?? null).lastInsertRowid,
  )
}

function decision(objectiveId: number, workspace: string, question: string): number {
  const r = raiseDecision(getDb(), {
    objective_id: objectiveId,
    workspace,
    source: 'worker',
    agent_slug: 'operation-kit-dev',
    briefing: {
      context: 'The rollout is ready and waits for the owner before it goes on.',
      question,
      options: [
        { key: 'A', label: 'Approve', pros: ['Goes ahead now'], cons: ['Ships today'], next: 'The bot goes ahead.' },
        { key: 'B', label: 'Hold', pros: ['No risk'], cons: ['Later'], next: 'The bot waits.' },
      ],
      recommended: 'A',
      recommended_why: 'It is ready.',
    },
    skipPolicy: true,
  })
  if (!r.ok) throw new Error(`raiseDecision failed: ${r.errors.join('; ')}`)
  return r.decision.id
}

beforeAll(async () => {
  writeBot('operation-kit-dev', 'Operation Kit Dev')
  await initDb()
  const db = getDb()
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')`).run(A)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Example Growth')`).run(B)
  db.prepare(`INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, A)
  db.prepare(`INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run()
  setLoopBotDepsForTest({ installedBotSlugs: () => ['operation-kit-dev'], botWorkspaceAllowlist: () => null, botMayUseWorkspace: () => true })

  // ── Workspace A ── decisions part: 2 open decisions + 1 missing-secret card + 1 goal no bot could unstick = 4
  id.decCard1 = card({ title: 'A: deploy waits on a decision', workspace: A, status: 'working', bot: 'operation-kit-dev' })
  id.dec1 = decision(id.decCard1, A, 'Deploy A now?')
  // A review card WITH an open decision: counted once, as a decision.
  id.decCard2 = card({ title: 'A: review card with a decision', workspace: A, status: 'review', verdict: 'pass' })
  id.dec2 = decision(id.decCard2, A, 'Accept the A copy change?')
  id.secretCard = card({ title: 'A: missing Stripe secret', workspace: A, status: 'working', needsSecret: JSON.stringify([{ name: 'STRIPE_KEY', reason: 'Billing' }]) })
  id.stuckLoop = loop({ title: 'A: stuck goal', workspace: A, state: 'open', unstick: 'person' })
  // Not counted: an answered decision, a delivered decision, a decision on a closed card.
  id.answeredCard = card({ title: 'A: answered', workspace: A, status: 'working' })
  id.answered = decision(id.answeredCard, A, 'Already answered?')
  recordChoice(db, id.answered, { choice: 'A', by: 'user1' })
  id.deliveredCard = card({ title: 'A: delivered', workspace: A, status: 'working' })
  id.delivered = decision(id.deliveredCard, A, 'Already delivered?')
  recordChoice(db, id.delivered, { choice: 'A', by: 'user1' })
  setOutcome(db, id.delivered, 'delivered', 'Delivered to the bot.')
  id.closedDecCard = card({ title: 'A: closed card with an old question', workspace: A, status: 'working' })
  id.closedDec = decision(id.closedDecCard, A, 'Question on a card that then closed?')
  db.prepare(`UPDATE objectives SET status = 'done', terminal_by_human = 1 WHERE id = ?`).run(id.closedDecCard)

  // cards part: 3 to sign off (2 ready for review + 1 whose AI review was blocked)
  id.ready1 = card({ title: 'A: ready 1', workspace: A, verdict: 'pass' })
  id.ready2 = card({ title: 'A: ready 2', workspace: A })
  id.blockedReview = card({ title: 'A: AI review blocked', workspace: A, verdict: 'blocked' })
  // Not counted: a closed card, a cancelled card, a review card a bot is still on,
  // a routine run, a child of an open card, a card still being worked, a deleted card.
  id.done = card({ title: 'A: done', workspace: A, status: 'done' })
  id.cancelled = card({ title: 'A: cancelled', workspace: A, status: 'cancelled' })
  id.live = card({ title: 'A: bot still on it', workspace: A, session: 'sess-1' })
  id.routineRun = card({ title: 'A: routine run', workspace: A, routine: 77 })
  id.child = card({ title: 'A: child of an open card', workspace: A, parent: id.decCard1 })
  id.working = card({ title: 'A: working', workspace: A, status: 'working' })
  id.deleted = card({ title: 'A: deleted', workspace: A })
  db.prepare(`UPDATE objectives SET deleted_at = datetime('now') WHERE id = ?`).run(id.deleted)

  // goals part: 2 to close (one asked for by the member). Not counted: an open goal, a closed goal.
  id.goal1 = loop({ title: 'A: goal ready 1', workspace: A, state: 'review' })
  id.goal2 = loop({ title: 'A: goal ready 2 (member asked)', workspace: A, state: 'review', requestedBy: MEMBER })
  id.openGoal = loop({ title: 'A: goal at work', workspace: A, state: 'open' })
  id.closedGoal = loop({ title: 'A: goal closed', workspace: A, state: 'closed' })

  // ── Workspace B ── 1 decision, 2 cards to sign off, 1 goal to close
  id.bDecCard = card({ title: 'B: decision card', workspace: B, status: 'working' })
  id.bDec = decision(id.bDecCard, B, 'Send the B batch?')
  id.bReady1 = card({ title: 'B: ready 1', workspace: B })
  id.bReady2 = card({ title: 'B: ready 2', workspace: B, verdict: 'pass' })
  id.bGoal = loop({ title: 'B: goal ready', workspace: B, state: 'review' })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api', agentKeyGuard)
  app.use('/api/needs-you', needsYouRouter)
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

const PARTS: NeedsYouPart[] = ['decisions', 'cards', 'goals']

describe('obj 904931: one Needs-you count', () => {
  it('returns the known total and three parts for one workspace', async () => {
    const a = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    expect(a.parts).toEqual({ decisions: 4, cards: 3, goals: 2 })
    expect(a.total).toBe(9)
    expect(a.workspace).toBe(A)
    expect(a.breakdown).toEqual({ decisions: 2, access_needs: 0, card_blockers: 1, loop_blockers: 1 })
  })

  it('obj 905479: the sidebar badge is open decisions plus blocked / access requests, without review cards or goals to close', async () => {
    const a = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    // All four kinds are present in workspace A.
    expect(a.parts.cards).toBe(3)
    expect(a.parts.goals).toBe(2)
    const b = a.breakdown
    expect(b.decisions).toBe(2)
    expect(b.access_needs + b.card_blockers + b.loop_blockers).toBe(2)
    // The badge is only the asks: 2 open decisions + 2 blocked requests.
    expect(a.badge).toBe(4)
    expect(a.badge).toBe(b.decisions + b.access_needs + b.card_blockers + b.loop_blockers)
    expect(a.badge).toBe(a.total - a.parts.cards - a.parts.goals)
    // The Needs you page still lists everything: the total and the parts do not change.
    expect(a.total).toBe(9)
    // Every workspace, and the older address the badge once read, agree.
    const all = await get('/api/needs-you/count?owner=all')
    expect(all.badge).toBe(5)
    expect(all.parts).toEqual({ decisions: 5, cards: 5, goals: 3 })
    expect((await get(`/api/decisions/queue/count?workspace=${A}&owner=all`)).badge).toBe(4)
  })

  it('the older badge address answers the same total and the same three parts', async () => {
    for (const ws of [`?workspace=${A}&owner=all`, `?workspace=${B}&owner=all`, '?owner=all']) {
      const one = await get(`/api/needs-you/count${ws}`)
      const old = await get(`/api/decisions/queue/count${ws}`)
      expect(old.total).toBe(one.total)
      expect(old.parts).toEqual(one.parts)
      expect(old.ids).toEqual(one.ids)
      // What the badge used to show is exactly the Decisions part.
      expect(old.count).toBe(one.parts.decisions)
      expect(one.total).toBe(one.parts.decisions + one.parts.cards + one.parts.goals)
    }
  })

  it('each part lists exactly as many rows as its number, of the right kind', async () => {
    for (const ws of [A, B, null]) {
      const scope = ws ? `&workspace=${ws}` : ''
      const head = await get(`/api/needs-you/count?owner=all${scope}`)
      expect(head.rows).toBeUndefined()
      const keys = new Set<string>()
      for (const part of PARTS) {
        const r = await get(`/api/needs-you/count?owner=all&part=${part}${scope}`)
        expect(r.rows).toHaveLength(head.parts[part])
        expect(r.parts).toEqual(head.parts)
        for (const row of r.rows ?? []) {
          expect(row.part).toBe(part)
          expect(keys.has(row.key)).toBe(false)
          keys.add(row.key)
        }
      }
      expect(keys.size).toBe(head.total)
    }
    const cards = await get(`/api/needs-you/count?owner=all&part=cards&workspace=${A}`)
    expect((cards.rows ?? []).map(r => r.id).sort((x, y) => x - y)).toEqual([id.ready1, id.ready2, id.blockedReview].sort((x, y) => x - y))
    const goals = await get(`/api/needs-you/count?owner=all&part=goals&workspace=${A}`)
    expect((goals.rows ?? []).map(r => r.id).sort((x, y) => x - y)).toEqual([id.goal1, id.goal2].sort((x, y) => x - y))
    const decisions = await get(`/api/needs-you/count?owner=all&part=decisions&workspace=${A}`)
    expect((decisions.rows ?? []).map(r => `${r.kind}:${r.id}`).sort()).toEqual(
      [`decision:${id.dec1}`, `decision:${id.dec2}`, `blocked_card:${id.secretCard}`, `blocked_goal:${id.stuckLoop}`].sort(),
    )
  })

  it('does not count an answered decision, a delivered decision or a closed card', async () => {
    const all = await get('/api/needs-you/count?owner=all')
    expect(all.ids).not.toContain(id.answered)
    expect(all.ids).not.toContain(id.delivered)
    expect(all.ids).not.toContain(id.closedDec)
    const cards = await get('/api/needs-you/count?owner=all&part=cards')
    const cardIds = (cards.rows ?? []).map(r => r.id)
    for (const gone of [id.done, id.cancelled, id.live, id.routineRun, id.child, id.working, id.deleted, id.decCard2, id.closedDecCard]) {
      expect(cardIds).not.toContain(gone)
    }
  })

  it('drops a decision the moment it is answered and a card the moment it is closed', async () => {
    const db = getDb()
    const extraCard = card({ title: 'A: one more decision', workspace: A, status: 'working' })
    const extra = decision(extraCard, A, 'One more?')
    const extraReady = card({ title: 'A: one more to sign off', workspace: A })
    const before = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    expect(before.parts).toEqual({ decisions: 5, cards: 4, goals: 2 })
    recordChoice(db, extra, { choice: 'A', by: 'user1' })
    db.prepare(`UPDATE objectives SET status = 'done' WHERE id IN (?, ?)`).run(extraReady, extraCard)
    const after = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    expect(after.parts).toEqual({ decisions: 4, cards: 3, goals: 2 })
    expect(after.total).toBe(9)
  })

  it('workspaces do not mix', async () => {
    const a = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    const b = await get(`/api/needs-you/count?workspace=${B}&owner=all`)
    const all = await get('/api/needs-you/count?owner=all')
    expect(b.parts).toEqual({ decisions: 1, cards: 2, goals: 1 })
    expect(all.parts).toEqual({ decisions: a.parts.decisions + b.parts.decisions, cards: a.parts.cards + b.parts.cards, goals: a.parts.goals + b.parts.goals })
    expect(all.total).toBe(a.total + b.total)
    for (const part of PARTS) {
      const rowsA = (await get(`/api/needs-you/count?owner=all&part=${part}&workspace=${A}`)).rows ?? []
      const rowsB = (await get(`/api/needs-you/count?owner=all&part=${part}&workspace=${B}`)).rows ?? []
      expect(rowsA.every(r => r.workspace === A)).toBe(true)
      expect(rowsB.every(r => r.workspace === B)).toBe(true)
    }
  })

  it('splits every part by bot, and the split adds up to the parts', async () => {
    const a = await get(`/api/needs-you/count?workspace=${A}&owner=all`)
    for (const part of PARTS) {
      const byBot = Object.values(a.split.by_bot).reduce((n, p) => n + p[part], 0)
      expect(byBot + a.split.other[part]).toBe(a.parts[part])
    }
    expect(a.split.by_bot['operation-kit-dev'].goals).toBe(2)
  })

  it('a member sees only their workspace, and only the goals they may close', async () => {
    const m = await get('/api/needs-you/count', MEMBER)
    // Decisions are answered by the card owner (the admin here): none for the member.
    // The missing-secret card and the stuck goal are visible to them in A.
    expect(m.ids).toEqual([])
    const goals = await get('/api/needs-you/count?part=goals', MEMBER)
    expect((goals.rows ?? []).map(r => r.id)).toEqual([id.goal2])
    expect(m.parts.goals).toBe(1)
    const cards = await get('/api/needs-you/count?part=cards', MEMBER)
    expect((cards.rows ?? []).every(r => r.workspace === A)).toBe(true)
    expect(cards.rows).toHaveLength(m.parts.cards)
    expect(m.total).toBe(m.parts.decisions + m.parts.cards + m.parts.goals)
  })

  it('refuses an unknown part', async () => {
    const res = await fetch(`${base}/api/needs-you/count?part=everything`, { headers: cookie(ADMIN) })
    expect(res.status).toBe(400)
  })
})
