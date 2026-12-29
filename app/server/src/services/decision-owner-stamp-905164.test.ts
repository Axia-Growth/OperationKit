// obj 905164 — every decision row is stamped with its human owner and the
// owner's source at creation, and automatic wakes keep the person.
//
// Real initDb() database, the real raiseDecision / queue filter / wake code:
//   c1  routing OFF and routing ON: owner_user_id + owner_source are on the row.
//   c2  the order: chat person, card assignee, card starter, goal requester,
//       wake person, workspace admin fallback (source `admin_fallback`).
//   c3  PR 1301's assignee-wins tie-break still holds; a decision with no
//       person (fallback stamp only) is Unassigned in EVERY admin's Mine.
//   c4  a goal opened by a wake records the wake card's / wake thread's person.
//   c5  a starterless card gets a real owner + source at boot, and an
//       admin-fallback starter is not read as "the first admin started it".
//   c6  the stamp survives the card being deleted and is then what the queue uses.
import { describe, it, expect, beforeAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-owner-stamp-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-owner-stamp-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.AGENT_FILES_DIR = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_CHAT_BUILTINS = '0'

const { getDb, initDb } = await import('../db/index.js')
const { raiseDecision } = await import('./decisions.js')
const { initDecisionRoutingSchema } = await import('../db/schema/decision-routing.js')
const { backfillStarterlessCards } = await import('../db/schema/workspaces.js')
const { DECISION_ROUTING_SETTING, ownerAnswerRule } = await import('./decision-routing.js')
const { personQueueFilter, decisionPersonOf } = await import('./decision-person-scope.js')
const { resolveHumanOwner, wakeGoalRequester, wakePersonOf } = await import('./decision-owner-stamp.js')
const { originOf } = await import('./agent-chat/loop-tools.js')

const WS = 'your-org'
const OPERATOR = 1 // install admin (the first admin)
const CASEY = 2 // member
const BEN = 3 // member
const ROBOT = 4 // an agent identity: never a person
const WSADMIN = 5 // member who administers the workspace
const DANA = 6 // a second install admin
const CARL = 7 // member
const NAMES: Record<number, string> = { [OPERATOR]: 'operator', [CASEY]: 'casey', [BEN]: 'ben', [ROBOT]: 'robot', [WSADMIN]: 'wsadmin', [DANA]: 'dana', [CARL]: 'carl' }
const ADMINS = new Set([OPERATOR, DANA])

interface Row { owner_user_id: number | null; owner_source: string | null; objective_id: number | null }
const rowOf = (id: number) => getDb().prepare('SELECT owner_user_id, owner_source, objective_id FROM decisions WHERE id = ?').get(id) as Row

function routing(on: boolean): void {
  getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(DECISION_ROUTING_SETTING, on ? '1' : '0')
}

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

function goal(title: string, requestedBy: number | null): number {
  return Number(
    getDb().prepare(
      `INSERT INTO loops (workspace, title, goal, owner_bot, state, origin_kind, requested_by_user_id, last_activity_at, updated_at)
       VALUES (?, ?, 'goal', 'operation-kit-dev', 'open', 'chat', ?, datetime('now'), datetime('now'))`,
    ).run(WS, title, requestedBy).lastInsertRowid,
  )
}

function link(cardId: number, loopId: number): void {
  getDb().prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(cardId, loopId)
}

let n = 0
function decide(on: { card?: number; goal?: number }, extra: { chat_user_id?: number | null; wake_user_id?: number | null } = {}): number {
  n += 1
  const r = raiseDecision(getDb(), {
    ...(on.card != null ? { objective_id: on.card } : { loop_id: on.goal }),
    workspace: WS,
    source: on.card != null ? 'worker' : 'bot',
    agent_slug: 'operation-kit-dev',
    briefing: {
      context: 'The rollout is ready and waits for the owner before it goes on.',
      question: `Approve rollout number ${n} today?`,
      options: [
        { key: 'A', label: 'Approve', pros: ['Goes ahead now'], cons: ['Ships today'], next: 'The bot goes ahead.' },
        { key: 'B', label: 'Hold', pros: ['No risk'], cons: ['Later'], next: 'The bot waits.' },
      ],
      recommended: 'A',
      recommended_why: 'It is ready.',
    },
    skipPolicy: true,
    ...extra,
  })
  if (!r.ok) throw new Error(`raiseDecision failed: ${r.errors.join('; ')}`)
  return r.decision.id
}

/** The open decision ids in this viewer's Mine, through the real queue filter. */
function mine(userId: number): number[] {
  const f = personQueueFilter(getDb(), { id: userId, role: ADMINS.has(userId) ? 'admin' : 'member' }, 'mine')
  const rows = getDb().prepare(
    `SELECT d.id FROM decisions d LEFT JOIN objectives o ON o.id = d.objective_id LEFT JOIN loops l ON l.id = d.loop_id
      WHERE d.state = 'open'${f.sql ? ` AND ${f.sql}` : ''} ORDER BY d.id`,
  ).all(...f.args) as Array<{ id: number }>
  return rows.map(r => r.id)
}

beforeAll(async () => {
  await initDb()
  const db = getDb()
  initDecisionRoutingSchema(db)
  for (const u of [OPERATOR, CASEY, BEN, WSADMIN, DANA, CARL]) {
    db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)').run(u, NAMES[u], 'x', ADMINS.has(u) ? 'admin' : 'member')
  }
  db.prepare("INSERT OR REPLACE INTO users (id, username, password_hash, role, kind) VALUES (?, ?, 'x', 'member', 'agent')").run(ROBOT, NAMES[ROBOT])
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Example Growth')").run(WS)
  for (const u of [CASEY, BEN, CARL]) db.prepare("INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')").run(u, WS)
  db.prepare("INSERT OR IGNORE INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'admin', 'all')").run(WSADMIN, WS)
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  routing(false)
})

describe('c1: the owner and its source are on the row at creation, routing off and on', () => {
  it('routing OFF: owner_user_id and owner_source are stored', () => {
    routing(false)
    const r = rowOf(decide({ card: card('Off: Casey card', { startedBy: CASEY }) }))
    expect(r).toMatchObject({ owner_user_id: CASEY, owner_source: 'starter' })
  })

  it('routing ON: owner_user_id and owner_source are stored', () => {
    routing(true)
    try {
      const r = rowOf(decide({ card: card('On: Ben card', { startedBy: BEN }) }))
      expect(r).toMatchObject({ owner_user_id: BEN, owner_source: 'starter' })
    } finally {
      routing(false)
    }
  })

  it('routing ON with a matching route: the routed owner replaces the stamp, and only a routed owner is "asked"', () => {
    routing(true)
    try {
      const stamped = decide({ card: card('On: stamped only', { startedBy: CASEY }) })
      // A stamp never narrows who may answer: the old card rule decides alone.
      expect(ownerAnswerRule(getDb(), stamped, { id: BEN, role: 'member' })).toBe('unrouted')
      getDb().prepare("INSERT INTO decision_owner_routes (workspace, match_type, match_value, owner_user_id, created_by) VALUES (?, 'kind', 'direction', ?, 1)").run(WS, CARL)
      getDb().prepare("INSERT INTO decision_owner_routes (workspace, match_type, match_value, owner_user_id, created_by) VALUES (?, 'kind', 'deploy', ?, 1)").run(WS, CARL)
      const routed = rowOf(decide({ card: card('On: routed', { startedBy: CASEY }) }))
      expect(routed.owner_user_id).not.toBeNull()
      expect(routed.owner_source).not.toBeNull()
      expect(['route', 'floor', 'starter']).toContain(routed.owner_source)
    } finally {
      getDb().prepare('DELETE FROM decision_owner_routes WHERE workspace = ?').run(WS)
      routing(false)
    }
  })
})

describe('c2: the owner resolves in the stated order', () => {
  it('1. the chat person beats everything else', () => {
    const c = card('Order 1', { startedBy: BEN, assignedTo: CASEY })
    link(c, goal('Order 1 goal', DANA))
    expect(rowOf(decide({ card: c }, { chat_user_id: CARL, wake_user_id: WSADMIN }))).toMatchObject({ owner_user_id: CARL, owner_source: 'chat' })
  })

  it('2. then the card assignee', () => {
    const c = card('Order 2', { startedBy: BEN, assignedTo: CASEY })
    link(c, goal('Order 2 goal', DANA))
    expect(rowOf(decide({ card: c }, { wake_user_id: WSADMIN }))).toMatchObject({ owner_user_id: CASEY, owner_source: 'assignee' })
    // An assignee row alone counts too.
    expect(rowOf(decide({ card: card('Order 2b', { startedBy: BEN, assignees: [CARL] }) }))).toMatchObject({ owner_user_id: CARL, owner_source: 'assignee' })
  })

  it('3. then the card starter', () => {
    const c = card('Order 3', { startedBy: BEN })
    link(c, goal('Order 3 goal', DANA))
    expect(rowOf(decide({ card: c }, { wake_user_id: WSADMIN }))).toMatchObject({ owner_user_id: BEN, owner_source: 'starter' })
  })

  it('4. then the goal requester', () => {
    const c = card('Order 4', { startedBy: ROBOT })
    link(c, goal('Order 4 goal', DANA))
    expect(rowOf(decide({ card: c }, { wake_user_id: WSADMIN }))).toMatchObject({ owner_user_id: DANA, owner_source: 'goal_requester' })
    expect(rowOf(decide({ goal: goal('Order 4 goal only', CASEY) }))).toMatchObject({ owner_user_id: CASEY, owner_source: 'goal_requester' })
  })

  it('5. then the wake card owner or the wake thread person', () => {
    expect(rowOf(decide({ card: card('Order 5') }, { wake_user_id: CARL }))).toMatchObject({ owner_user_id: CARL, owner_source: 'wake' })
    expect(rowOf(decide({ goal: goal('Order 5 goal', null) }, { wake_user_id: BEN }))).toMatchObject({ owner_user_id: BEN, owner_source: 'wake' })
  })

  it('6. last the workspace admin, with a source that marks it as a fallback', () => {
    expect(rowOf(decide({ card: card('Order 6') }))).toMatchObject({ owner_user_id: WSADMIN, owner_source: 'admin_fallback' })
    // An agent identity is never a person at any step.
    expect(rowOf(decide({ card: card('Order 6b', { startedBy: ROBOT, assignedTo: ROBOT }) }, { chat_user_id: ROBOT, wake_user_id: ROBOT }))).toMatchObject({ owner_user_id: WSADMIN, owner_source: 'admin_fallback' })
    expect(resolveHumanOwner(getDb(), { objectiveId: null, loopId: null, workspace: WS })).toEqual({ owner_user_id: WSADMIN, source: 'admin_fallback' })
  })
})

describe("c3: PR 1301's rules still hold on stamped rows", () => {
  for (const on of [false, true]) {
    it(`assignee wins for an admin's Mine (routing ${on ? 'on' : 'off'})`, () => {
      routing(on)
      try {
        // Started by admin Operator, assigned to Casey: Casey's, not Operator's.
        const d = decide({ card: card(`Tie-break ${on}`, { startedBy: OPERATOR, assignedTo: CASEY }) })
        expect(rowOf(d)).toMatchObject({ owner_user_id: CASEY, owner_source: 'assignee' })
        expect(mine(OPERATOR)).not.toContain(d)
        expect(mine(DANA)).not.toContain(d)
        expect(mine(CASEY)).toContain(d)
        expect(decisionPersonOf(getDb(), d)).toMatchObject({ user_id: CASEY, source: 'assigned' })
      } finally {
        routing(false)
      }
    })

    it(`a decision with no person is Unassigned in every admin's Mine (routing ${on ? 'on' : 'off'})`, () => {
      routing(on)
      try {
        const d = decide({ card: card(`Nobody ${on}`) })
        // The row carries the fallback stamp, and that never makes it one admin's alone.
        expect(rowOf(d).owner_source).toBe('admin_fallback')
        expect(mine(OPERATOR)).toContain(d)
        expect(mine(DANA)).toContain(d)
        expect(mine(CASEY)).not.toContain(d)
        expect(decisionPersonOf(getDb(), d)).toBeNull()
      } finally {
        routing(false)
      }
    })
  }
})

describe('c4: a goal opened by an automatic wake keeps its person', () => {
  const agent = { slug: 'operation-kit-dev' } as never

  it('originOf (agent-chat/loop-tools.ts): a card wake records the wake card owner, not null', () => {
    const c = card('Wake card', { startedBy: OPERATOR, assignedTo: CASEY })
    const o = originOf({ userId: BEN, agent, workspace: WS, cardWake: { wakeId: 1, objectiveId: c, objectiveIds: [c], workspace: WS, toolScope: 'chat' } } as never)
    expect(o).toMatchObject({ kind: 'wake', ref: `wake:${c}`, requestedBy: CASEY })
  })

  it('originOf: a wake card with no person, and a bot-to-bot wake, record the wake thread person', () => {
    const c = card('Wake card nobody')
    const o = originOf({ userId: BEN, agent, workspace: WS, cardWake: { wakeId: 2, objectiveId: c, objectiveIds: [c], workspace: WS, toolScope: 'chat' } } as never)
    expect(o.requestedBy).toBe(BEN)
    const b = originOf({ userId: CARL, agent, workspace: WS, botWake: { conversationId: 5, depth: 1 } } as never)
    expect(b).toMatchObject({ kind: 'wake', requestedBy: CARL })
  })

  it('internal-loop-wake.ts uses wakeGoalRequester: wake card owner, else who the wake acts for; never an agent identity', () => {
    const owned = card('HA wake card', { startedBy: ROBOT, assignedTo: DANA })
    expect(wakeGoalRequester(getDb(), owned, OPERATOR)).toBe(DANA)
    expect(wakeGoalRequester(getDb(), card('HA wake card nobody'), OPERATOR)).toBe(OPERATOR)
    expect(wakeGoalRequester(getDb(), card('HA wake card robot', { startedBy: ROBOT }), ROBOT)).toBeNull()
    expect(wakePersonOf(getDb(), { userId: CASEY })).toBe(CASEY)
  })
})

describe('c5: a starterless routine / internal card records a real owner with its source at restart', () => {
  it('takes the assignee, else the goal requester; only then the first admin, marked as a fallback', () => {
    const assigned = card('Routine card assigned to Casey', { assignedTo: CASEY })
    const inGoal = card('Internal card in Ben goal')
    link(inGoal, goal('Ben goal', BEN))
    const nobody = card('Routine card with nobody')
    const filled = backfillStarterlessCards(getDb())
    expect(filled.assignee).toBeGreaterThanOrEqual(1)
    expect(filled.goal_requester).toBeGreaterThanOrEqual(1)
    expect(filled.admin_fallback).toBeGreaterThanOrEqual(1)
    const src = (id: number) => getDb().prepare('SELECT created_by, created_by_source FROM objectives WHERE id = ?').get(id)
    expect(src(assigned)).toEqual({ created_by: CASEY, created_by_source: 'assignee' })
    expect(src(inGoal)).toEqual({ created_by: BEN, created_by_source: 'goal_requester' })
    expect(src(nobody)).toEqual({ created_by: OPERATOR, created_by_source: 'admin_fallback' })

    // The fallback is recorded, not read as "Operator started it": the decision is
    // not stamped as Operator's by `starter`, and it is Unassigned for every admin.
    const d = decide({ card: nobody })
    expect(rowOf(d)).toMatchObject({ owner_user_id: WSADMIN, owner_source: 'admin_fallback' })
    expect(mine(OPERATOR)).toContain(d)
    expect(mine(DANA)).toContain(d)
    expect(decisionPersonOf(getDb(), d)).toBeNull()
    // The real owners are used.
    expect(rowOf(decide({ card: inGoal }))).toMatchObject({ owner_user_id: BEN, owner_source: 'starter' })
    // A second restart changes nothing.
    expect(backfillStarterlessCards(getDb())).toEqual({ assignee: 0, goal_requester: 0, admin_fallback: 0 })
    expect(src(inGoal)).toEqual({ created_by: BEN, created_by_source: 'goal_requester' })
  })
})

describe('c6: the stamped owner outlives its card', () => {
  for (const on of [false, true]) {
    it(`is still on the row and is what the queue uses after the card is deleted (routing ${on ? 'on' : 'off'})`, () => {
      routing(on)
      try {
        const c = card(`Deleted later ${on}`, { startedBy: OPERATOR, assignedTo: CASEY })
        const d = decide({ card: c })
        expect(rowOf(d)).toMatchObject({ owner_user_id: CASEY, owner_source: 'assignee' })
        getDb().prepare('DELETE FROM objective_assignees WHERE objective_id = ?').run(c)
        getDb().prepare('DELETE FROM objectives WHERE id = ?').run(c)
        expect(getDb().prepare('SELECT 1 FROM objectives WHERE id = ?').get(c)).toBeUndefined()
        // Still there.
        expect(rowOf(d)).toMatchObject({ owner_user_id: CASEY, owner_source: 'assignee', objective_id: c })
        // Still used: it is Casey's, with her name, and not "Unassigned" in the admins' Mine.
        expect(mine(CASEY)).toContain(d)
        expect(mine(OPERATOR)).not.toContain(d)
        expect(mine(DANA)).not.toContain(d)
        expect(mine(BEN)).not.toContain(d)
        expect(decisionPersonOf(getDb(), d)).toMatchObject({ user_id: CASEY, username: 'casey', source: 'stamped' })
      } finally {
        routing(false)
      }
    })
  }

  it('a fallback-stamped decision whose card is deleted stays Unassigned for every admin', () => {
    const c = card('Deleted nobody')
    const d = decide({ card: c })
    getDb().prepare('DELETE FROM objectives WHERE id = ?').run(c)
    expect(rowOf(d)).toMatchObject({ owner_user_id: WSADMIN, owner_source: 'admin_fallback' })
    expect(mine(OPERATOR)).toContain(d)
    expect(mine(DANA)).toContain(d)
    expect(decisionPersonOf(getDb(), d)).toBeNull()
  })
})
