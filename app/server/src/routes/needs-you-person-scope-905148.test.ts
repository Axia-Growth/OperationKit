// obj 905148 — Needs you decisions and the shared count belong to the signed-in person.
//
// Known data read through the real routes on a real initDb() database:
//   c1  a member's GET /api/decisions/queue and GET /api/needs-you/count return
//       no decision from a card or goal started by and assigned to someone
//       else, also when they ask for `owner=all`.
//   c2  an install admin gets Mine by default and everything under `owner=all`,
//       each item with its person's name.
//   c3  the response tells the page who may filter: `can_filter` is true for an
//       install admin only.
//   c4  the shared count (the badge) is the Mine list, id for id.
//   c5  a decision with no starter, assignee or asked person stays in every
//       install admin's Mine, with `person: null` (Unassigned).
//   The example from the card: a decision on Casey's card is not in admin Operator's
//   default queue, and is in Casey's.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import type { DecisionQueueResponse, NeedsYouCountResponse } from '@operationkit/shared'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-you-person-scope-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-needs-you-person-scope-xxxxxx'
process.env.TRANSCRIPT_DIR = TMP
const AGENTS = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: needsYouRouter } = await import('./needs-you.js')
const { setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { raiseDecision } = await import('../services/decisions.js')
const { initDecisionRoutingSchema } = await import('../db/schema/decision-routing.js')

const WS = 'your-org'
const OPERATOR = 1 // install admin
const CASEY = 2 // member
const BEN = 3 // member
const ROBOT = 4 // an agent identity: never a person
const WSADMIN = 5 // member who administers the workspace
const DANA = 6 // a second install admin
const PEOPLE = [OPERATOR, CASEY, BEN, WSADMIN, DANA]
const ADMINS = new Set([OPERATOR, DANA])
const NAMES: Record<number, string> = { [OPERATOR]: 'operator', [CASEY]: 'casey', [BEN]: 'ben', [ROBOT]: 'robot', [WSADMIN]: 'wsadmin', [DANA]: 'dana' }

let server: http.Server
let base: string
const d: Record<string, number> = {}

const cookie = (userId: number) => ({
  Cookie: `token=${jwt.sign({ id: userId, username: NAMES[userId], role: ADMINS.has(userId) ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`,
})

async function get<T>(url: string, as: number): Promise<T> {
  const res = await fetch(`${base}${url}`, { headers: cookie(as) })
  expect(res.status).toBe(200)
  return (await res.json()) as T
}
const queue = (as: number, qs = '') => get<DecisionQueueResponse>(`/api/decisions/queue${qs}`, as)
const count = (as: number, qs = '') => get<NeedsYouCountResponse>(`/api/needs-you/count${qs}`, as)
const ids = (r: DecisionQueueResponse) => r.items.map(i => i.decision.id).sort((a, b) => a - b)
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b)

function card(title: string, o: { startedBy?: number | null; assignedTo?: number | null; assignees?: number[] } = {}): number {
  const id = Number(
    getDb().prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, origin, updated_at)
       VALUES (?, '', ?, 'working', 'task', 'general', ?, ?, 'general', 'manual', datetime('now'))`,
    ).run(title, WS, o.startedBy ?? null, o.assignedTo ?? null).lastInsertRowid,
  )
  for (const u of o.assignees ?? []) getDb().prepare('INSERT INTO objective_assignees (objective_id, user_id) VALUES (?, ?)').run(id, u)
  return id
}

function goal(title: string, startedBy: number | null): number {
  return Number(
    getDb().prepare(
      `INSERT INTO loops (workspace, title, goal, owner_bot, state, origin_kind, requested_by_user_id, last_activity_at, updated_at)
       VALUES (?, ?, 'goal', 'operation-kit-dev', 'open', 'chat', ?, datetime('now'), datetime('now'))`,
    ).run(WS, title, startedBy).lastInsertRowid,
  )
}

function decide(on: { card?: number; goal?: number }, question: string): number {
  const r = raiseDecision(getDb(), {
    ...(on.card != null ? { objective_id: on.card } : { loop_id: on.goal }),
    workspace: WS,
    source: on.card != null ? 'worker' : 'bot',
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
  fs.mkdirSync(path.join(AGENTS, 'operation-kit-dev'), { recursive: true })
  fs.writeFileSync(
    path.join(AGENTS, 'operation-kit-dev', 'agent.md'),
    '---\nname: Operation Kit Dev\nslug: operation-kit-dev\ndescription: Dev\navatar: OK\ncolour: blue\nversion: 1.0.0\nauthor: test\nknowledge_folders: []\ntools: []\n---\nPrompt.\n',
  )
  await initDb()
  const db = getDb()
  initDecisionRoutingSchema(db)
  for (const u of [OPERATOR, CASEY, BEN, WSADMIN, DANA]) {
    db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(u, NAMES[u], 'x', ADMINS.has(u) ? 'admin' : 'member')
  }
  db.prepare("INSERT OR REPLACE INTO users (id, username, password_hash, role, kind) VALUES (?, ?, 'x', 'member', 'agent')").run(ROBOT, NAMES[ROBOT])
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Example Growth')").run(WS)
  for (const u of [CASEY, BEN]) db.prepare("INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')").run(u, WS)
  db.prepare("INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'admin', 'all')").run(WSADMIN, WS)
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  setLoopBotDepsForTest({ installedBotSlugs: () => ['operation-kit-dev'], botWorkspaceAllowlist: () => null, botMayUseWorkspace: () => true })

  // The card's example: a decision on a card started by and assigned to Casey.
  d.avas = decide({ card: card('Casey: outreach batch', { startedBy: CASEY, assignedTo: CASEY }) }, 'Send the Casey batch today?')
  // Operator's own card.
  d.mikes = decide({ card: card('Operator: pricing page', { startedBy: OPERATOR }) }, 'Publish the new pricing page?')
  // Started by Operator, assigned to Casey: Casey's. For an install admin the assignee wins.
  d.shared = decide({ card: card('Operator started, Casey assigned', { startedBy: OPERATOR, assignedTo: CASEY }) }, 'Approve the shared deploy?')
  // Ben's card, with Ben as an extra assignee row only.
  d.bens = decide({ card: card('Ben: invoices', { assignees: [BEN] }) }, 'Pay the Ben invoice now?')
  // Nobody on it: no starter, no assignee.
  d.nobody = decide({ card: card('No person on this card') }, 'Delete the old staging data?')
  // Started by an agent identity only: still nobody.
  d.robot = decide({ card: card('Started by an agent identity', { startedBy: ROBOT }) }, 'Deploy the robot change?')
  // Goal-only decisions: one on a goal Casey started, one on a goal no person started.
  d.avaGoal = decide({ goal: goal('Casey goal', CASEY) }, 'Spend more on the Casey goal?')
  d.orphanGoal = decide({ goal: goal('Goal nobody started', null) }, 'Spend more on the orphan goal?')

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/decisions', decisionsRouter)
  app.use('/api/needs-you', needsYouRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('c1: a member gets only their own decisions from the API', () => {
  it('Casey gets her card, the card assigned to her and her goal; nothing started by and assigned to someone else', async () => {
    const q = await queue(CASEY)
    expect(ids(q)).toEqual(sorted([d.avas, d.shared, d.avaGoal]))
    for (const other of [d.mikes, d.bens, d.nobody, d.robot, d.orphanGoal]) expect(ids(q)).not.toContain(other)
  })

  it('asking for owner=all changes nothing for a member, on the list and on the count', async () => {
    const mine = await queue(CASEY)
    const all = await queue(CASEY, '?owner=all')
    expect(ids(all)).toEqual(ids(mine))
    expect(all.owner_scope).toEqual({ scope: 'mine', can_filter: false })
    const c = await count(CASEY, '?owner=all&part=decisions')
    expect(sorted(c.ids)).toEqual(ids(mine))
    expect(sorted(c.rows!.filter(r => r.kind === 'decision').map(r => r.id))).toEqual(ids(mine))
  })

  it('Ben gets only his own; a workspace admin gets only the goal nobody started', async () => {
    expect(ids(await queue(BEN))).toEqual([d.bens])
    const ws = await queue(WSADMIN, '?owner=all')
    expect(ids(ws)).toEqual([d.orphanGoal])
    expect(ids(ws)).not.toContain(d.avaGoal)
  })
})

describe('c2: an install admin gets Mine by default and everything under All', () => {
  it('the default is Mine: the decision on Casey’s card is not in Operator’s queue', async () => {
    const q = await queue(OPERATOR)
    expect(q.owner_scope).toEqual({ scope: 'mine', can_filter: true })
    expect(ids(q)).toEqual(sorted([d.mikes, d.nobody, d.robot, d.orphanGoal]))
    expect(ids(q)).not.toContain(d.avas)
    expect(ids(q)).not.toContain(d.shared) // Operator started it, but it is assigned to Casey
    expect(ids(q)).not.toContain(d.bens)
    expect(ids(q)).not.toContain(d.avaGoal)
    expect(ids(await queue(OPERATOR, '?owner=mine'))).toEqual(ids(q))
  })

  it('All lists every person’s decisions, each with its person’s name', async () => {
    const q = await queue(OPERATOR, '?owner=all')
    expect(q.owner_scope).toEqual({ scope: 'all', can_filter: true })
    expect(ids(q)).toEqual(sorted(Object.values(d)))
    const who = Object.fromEntries(q.items.map(i => [i.decision.id, i.person ? `${i.person.username}:${i.person.source}` : null]))
    expect(who).toEqual({
      [d.avas]: 'casey:assigned',
      [d.mikes]: 'operator:started',
      [d.shared]: 'casey:assigned',
      [d.bens]: 'ben:assigned',
      [d.nobody]: null,
      [d.robot]: null,
      [d.avaGoal]: 'casey:goal',
      [d.orphanGoal]: null,
    })
  })
})

describe('c3: only an install admin is offered the filter', () => {
  it('can_filter is true for admins and false for every member', async () => {
    for (const u of PEOPLE) {
      expect((await queue(u)).owner_scope?.can_filter, NAMES[u]).toBe(ADMINS.has(u))
    }
  })
})

describe('c4: the shared count (the badge) is the Mine list', () => {
  it('for every person, the count’s decision ids are the default queue’s ids', async () => {
    for (const u of PEOPLE) {
      const q = await queue(u)
      const c = await count(u, '?part=decisions')
      const older = await get<NeedsYouCountResponse>('/api/decisions/queue/count', u)
      expect(sorted(c.ids), NAMES[u]).toEqual(ids(q))
      expect(c.decisions_count, NAMES[u]).toBe(q.items.length)
      expect(c.parts.decisions, NAMES[u]).toBe(c.rows!.length)
      // The badge reads the older address: the same object, the same Mine scope.
      expect(sorted(older.ids), NAMES[u]).toEqual(ids(q))
      expect(older.count, NAMES[u]).toBe(c.count)
      expect(older.total, NAMES[u]).toBe(c.total)
    }
  })

  it('Operator’s badge does not count Casey’s decisions; the All count does', async () => {
    const mine = await count(OPERATOR)
    const all = await count(OPERATOR, '?owner=all')
    expect(mine.ids).not.toContain(d.avas)
    expect(all.ids).toContain(d.avas)
    expect(all.decisions_count - mine.decisions_count).toBe(4) // Casey’s card, the card assigned to Casey, Ben’s card, Casey’s goal
  })
})

describe('c5: a decision with nobody on it is never hidden from everyone', () => {
  it('Unassigned decisions are in every install admin’s Mine, with person null', async () => {
    for (const admin of [OPERATOR, DANA]) {
      const q = await queue(admin)
      for (const id of [d.nobody, d.robot, d.orphanGoal]) {
        const item = q.items.find(i => i.decision.id === id)
        expect(item, `${NAMES[admin]} #${id}`).toBeDefined()
        expect(item!.person).toBeNull()
      }
      expect((await count(admin)).ids).toEqual(expect.arrayContaining([d.nobody, d.robot, d.orphanGoal]))
    }
    // Dana started nothing: her Mine is exactly the Unassigned ones.
    expect(ids(await queue(DANA))).toEqual(sorted([d.nobody, d.robot, d.orphanGoal]))
  })

  it('every open decision is in at least one person’s Mine', async () => {
    const all = ids(await queue(OPERATOR, '?owner=all'))
    const union = new Set<number>()
    for (const u of PEOPLE) for (const id of ids(await queue(u))) union.add(id)
    expect(sorted([...union])).toEqual(all)
  })
})

describe('with decision routing on, the person explicitly asked owns the decision', () => {
  it('a decision asked of Ben on Operator’s card is Ben’s, not Operator’s; All names Ben', async () => {
    const db = getDb()
    db.prepare("INSERT INTO settings (key, value) VALUES ('decision_routing_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
    try {
      db.prepare("UPDATE decisions SET owner_user_id = ?, owner_source = 'manual', owner_assigned_at = datetime('now') WHERE id = ?").run(BEN, d.mikes)
      expect(ids(await queue(BEN))).toEqual(sorted([d.bens, d.mikes]))
      expect(ids(await queue(OPERATOR))).not.toContain(d.mikes)
      const all = await queue(OPERATOR, '?owner=all')
      expect(all.items.find(i => i.decision.id === d.mikes)?.person).toEqual({ user_id: BEN, username: 'ben', source: 'asked' })
      // Still nothing hidden: the Unassigned ones stay in the admin's Mine.
      expect(ids(await queue(OPERATOR))).toEqual(expect.arrayContaining([d.nobody, d.robot, d.orphanGoal]))
      expect(sorted((await count(OPERATOR)).ids)).toEqual(ids(await queue(OPERATOR)))
    } finally {
      db.prepare("UPDATE decisions SET owner_user_id = NULL, owner_source = NULL, owner_assigned_at = NULL WHERE id = ?").run(d.mikes)
      db.prepare("DELETE FROM settings WHERE key = 'decision_routing_enabled'").run()
    }
  })
})
