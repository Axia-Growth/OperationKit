// obj 902217: the loops service on a real initDb() database (docs/design/LOOPS.md §3, §4, §6, §10).
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'

// flow-agent.ts reaches the session layer, which loads node-pty; no test here spawns one
// (same mock as flow-engine.test.ts).
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in loops tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loops'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../../db/index.js')
const { initLoopsSchema, LOOP_SETTING_DEFAULTS } = await import('../../db/schema/loops.js')
const loops = await import('./index.js')
const { createFlowAgentCard } = await import('../flow-agent.js')
const {
  createLoop, linkCards, unlinkCard, linkInheritedLoop, loopIdOfCard, listLoopCardLinks, listLoopEvents,
  addHelper, removeHelper, handoffLoop, postLoopUpdate, editLoop, completeLoop, closeLoop, sendBackLoop,
  dropLoop, reopenLoop, mayPersonCloseLoop, requireLoop, activeHelpers, LoopError,
} = loops

type Db = ReturnType<typeof getDb>
let db: Db

const WS = 'ws-loops'
const OTHER_WS = 'ws-other'
const DEV = { type: 'bot' as const, slug: 'operation-kit-dev' }
const LEGAL = { type: 'bot' as const, slug: 'legal-bot' }
const STRANGER = { type: 'bot' as const, slug: 'stranger-bot' }
let installAdmin: number
let wsAdmin: number
let member: number
let requester: number

function card(title: string, opts: { parent?: number | null; status?: string; workspace?: string } = {}): number {
  return Number(db.prepare('INSERT INTO objectives (title, status, type, workspace, parent_id) VALUES (?, ?, ?, ?, ?)')
    .run(title, opts.status ?? 'done', 'task', opts.workspace ?? WS, opts.parent ?? null).lastInsertRowid)
}
function user(name: string, role: 'admin' | 'member', wsRole?: 'admin' | 'member'): number {
  const id = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'x', ?)").run(name, role).lastInsertRowid)
  if (wsRole) db.prepare('INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, ?)').run(id, WS, wsRole)
  return id
}
function person(id: number) { return { type: 'person' as const, userId: id } }
function newLoop(over: Partial<Parameters<typeof createLoop>[1]> = {}) {
  return createLoop(db, { actor: DEV, workspace: WS, title: 'Knowledge base update', goal: 'The KB is rebuilt on the event log', originKind: 'chat', ...over })
}
function code(fn: () => unknown): string {
  try { fn() } catch (e) { if (e instanceof LoopError) return e.code; throw e }
  return 'no error'
}
function err(fn: () => unknown): InstanceType<typeof LoopError> {
  try { fn() } catch (e) { if (e instanceof LoopError) return e; throw e }
  throw new Error('expected a LoopError')
}
function kinds(loopId: number): string[] {
  return listLoopEvents(db, loopId, { limit: 200 }).map(e => e.kind).reverse()
}
function setting(key: string): string | undefined {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value
}

beforeAll(() => {
  initDb()
  db = getDb()
  installAdmin = user('install-admin', 'admin')
  wsAdmin = user('ws-admin', 'member', 'admin')
  member = user('member', 'member', 'member')
  requester = user('asker', 'member', 'member')
})

beforeEach(() => {
  db.exec('DELETE FROM loop_cards; DELETE FROM loop_bots; DELETE FROM decisions')
})

describe('schema and settings', () => {
  it('seeds loops_enabled = 0 and loops_stuck_after_hours = 48, and the switch reads off', () => {
    expect(setting('loops_enabled')).toBe('0')
    expect(setting('loops_stuck_after_hours')).toBe('48')
    expect(setting('loops_idle_nudge_hours')).toBe('12')
    expect(setting('loops_wake_post_to_chat')).toBe('0')
    expect(LOOP_SETTING_DEFAULTS.loops_enabled).toBe('0')
    expect(loops.loopsEnabled(db)).toBe(false)
    expect(loops.loopsStuckAfterHours(db)).toBe(48)
    expect(loops.loopsWakePostToChat(db)).toBe(false)
  })

  it('re-running the schema never overwrites an operator setting', () => {
    db.prepare("UPDATE settings SET value = '24' WHERE key = 'loops_stuck_after_hours'").run()
    initLoopsSchema(db)
    expect(loops.loopsStuckAfterHours(db)).toBe(24)
    db.prepare("UPDATE settings SET value = 'nonsense' WHERE key = 'loops_stuck_after_hours'").run()
    expect(loops.loopsStuckAfterHours(db)).toBe(48)
    db.prepare("UPDATE settings SET value = '48' WHERE key = 'loops_stuck_after_hours'").run()
  })

  it('a card is in at most one loop (loop_cards.objective_id is the primary key)', () => {
    const c = card('pk')
    db.prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, 1)').run(c)
    expect(() => db.prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, 2)').run(c)).toThrow(/UNIQUE|PRIMARY/)
  })

  it('a key pasted into a loop or an update is redacted on write', () => {
    const GHP = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
    const { loop } = newLoop({ title: 'Scrub', goal: `Rotate ${GHP}` })
    expect(loop.goal).toContain('[REDACTED:GITHUB_TOKEN]')
    postLoopUpdate(db, loop.id, { actor: DEV, body: `used ${GHP}` })
    expect(listLoopEvents(db, loop.id, { limit: 1 })[0].body).toContain('[REDACTED:GITHUB_TOKEN]')
  })
})

describe('createLoop', () => {
  it('a bot owns the loop it starts; no requester when a bot starts it on its own', () => {
    const { loop } = newLoop({ originKind: 'wake', originRef: 'wake:5' })
    expect(loop).toMatchObject({ state: 'open', owner_bot: DEV.slug, requested_by_user_id: null, origin_kind: 'wake', health: 'ok', sent_back_count: 0 })
    expect(loop.last_bot_activity_at).toBeTruthy()
    expect(kinds(loop.id)).toEqual(['created'])
  })

  it('the requester and excerpt are what the server passes; the excerpt is cut to 1,000 chars', () => {
    const { loop } = newLoop({ requestedByUserId: requester, originRef: 'chat:77', originExcerpt: 'x'.repeat(1500) })
    expect(loop.requested_by_user_id).toBe(requester)
    expect(loop.origin_excerpt).toHaveLength(1000)
  })

  it('a bot cannot start a loop for another owner; a person must name the owner', () => {
    expect(code(() => newLoop({ ownerBot: LEGAL.slug }))).toBe('not_allowed')
    expect(code(() => newLoop({ actor: person(member) }))).toBe('invalid_input')
    const { loop } = newLoop({ actor: person(member), ownerBot: LEGAL.slug, originKind: 'manual' })
    expect(loop.owner_bot).toBe(LEGAL.slug)
    expect(loop.requested_by_user_id).toBe(member)
    expect(loop.last_bot_activity_at).toBeNull()
  })

  it('refuses a missing title / goal and an unknown origin', () => {
    expect(code(() => newLoop({ title: '  ' }))).toBe('invalid_input')
    expect(code(() => newLoop({ goal: '' }))).toBe('invalid_input')
    expect(code(() => newLoop({ originKind: 'email' as never }))).toBe('invalid_input')
  })

  it('links cards in the same transaction; a bad card means no loop at all', () => {
    const before = (db.prepare('SELECT COUNT(*) n FROM loops').get() as { n: number }).n
    expect(code(() => newLoop({ cardIds: [999999] }))).toBe('not_found')
    expect((db.prepare('SELECT COUNT(*) n FROM loops').get() as { n: number }).n).toBe(before)
    const c = card('first card')
    const { loop, cards } = newLoop({ cardIds: [c] })
    expect(cards?.linked).toEqual([c])
    expect(loopIdOfCard(db, c)).toBe(loop.id)
  })
})

describe('linking cards (§6)', () => {
  it('links a card with its whole subtree, each child with inherited_from = its parent', () => {
    const p = card('parent')
    const c1 = card('child 1', { parent: p })
    const c2 = card('child 2', { parent: p })
    const g = card('grandchild', { parent: c1 })
    const { loop } = newLoop()
    const r = linkCards(db, loop.id, [p], { actor: DEV })
    expect(r.linked).toEqual([p])
    expect(r.inherited.sort((a, b) => a - b)).toEqual([c1, c2, g])
    const byId = Object.fromEntries(listLoopCardLinks(db, loop.id).map(l => [l.objective_id, l]))
    expect(byId[p]).toMatchObject({ inherited_from: null, linked_by: 'bot:operation-kit-dev' })
    expect(byId[c1].inherited_from).toBe(p)
    expect(byId[g].inherited_from).toBe(c1)
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev).toMatchObject({ kind: 'card_linked', objective_id: p, actor_type: 'bot', actor: DEV.slug })
    expect(JSON.parse(ev.meta!).children).toHaveLength(3)
    // linking again is a no-op
    expect(linkCards(db, loop.id, [p], { actor: DEV })).toMatchObject({ linked: [], already: [p], inherited: [] })
  })

  it('include_children: false links only the named card', () => {
    const p = card('p'); card('c', { parent: p })
    const { loop } = newLoop()
    expect(linkCards(db, loop.id, [p], { actor: DEV, includeChildren: false }).inherited).toEqual([])
  })

  it('a card in another workspace is "not found", and nothing is written', () => {
    const ok = card('mine')
    const far = card('theirs', { workspace: OTHER_WS })
    const { loop } = newLoop()
    expect(code(() => linkCards(db, loop.id, [ok, far], { actor: DEV }))).toBe('not_found')
    expect(loopIdOfCard(db, ok)).toBeNull()
  })

  it('a card in another loop is refused with that loop id; a person may move it', () => {
    const c = card('contested')
    const a = newLoop({ title: 'A' }).loop
    const b = newLoop({ title: 'B', actor: person(member), ownerBot: LEGAL.slug }).loop
    linkCards(db, a.id, [c], { actor: DEV })
    const e = err(() => linkCards(db, b.id, [c], { actor: person(member) }))
    expect(e.code).toBe('card_in_other_loop')
    expect(e.details.loop_id).toBe(a.id)
    linkCards(db, b.id, [c], { actor: person(member), move: true })
    expect(loopIdOfCard(db, c)).toBe(b.id)
    expect(kinds(a.id).slice(-1)).toEqual(['card_unlinked'])
    expect(JSON.parse(listLoopEvents(db, b.id, { limit: 1 })[0].meta!).moved_from).toBe(a.id)
  })

  it('a card is never moved out of a closed or dropped loop (F7)', () => {
    for (const state of ['closed', 'dropped']) {
      const c = card(`ended ${state}`)
      const from = newLoop({ title: `ended ${state}` }).loop
      const to = newLoop({ title: `target ${state}` }).loop
      linkCards(db, from.id, [c], { actor: DEV })
      db.prepare('UPDATE loops SET state = ? WHERE id = ?').run(state, from.id)
      const before = kinds(from.id)
      const e = err(() => linkCards(db, to.id, [c], { actor: person(member), move: true }))
      expect(e.code).toBe('not_active')
      expect(e.status).toBe(409)
      expect(loopIdOfCard(db, c)).toBe(from.id)
      expect(kinds(from.id)).toEqual(before)
    }
  })

  it('a bot moves a card only between two loops it owns', () => {
    const c = card('bot move')
    const mine1 = newLoop({ title: 'M1' }).loop
    const mine2 = newLoop({ title: 'M2' }).loop
    const legal = newLoop({ title: 'L', actor: LEGAL }).loop
    linkCards(db, legal.id, [c], { actor: LEGAL })
    expect(code(() => linkCards(db, mine1.id, [c], { actor: DEV, move: true }))).toBe('not_allowed')
    const c2 = card('bot move 2')
    linkCards(db, mine1.id, [c2], { actor: DEV })
    linkCards(db, mine2.id, [c2], { actor: DEV, move: true })
    expect(loopIdOfCard(db, c2)).toBe(mine2.id)
  })

  it('children already in another loop are left there and reported', () => {
    const p = card('p2'); const c = card('c2', { parent: p })
    const other = newLoop({ title: 'Other' }).loop
    linkCards(db, other.id, [c], { actor: DEV })
    const { loop } = newLoop({ title: 'Mine' })
    const r = linkCards(db, loop.id, [p], { actor: DEV })
    expect(r.skipped_children).toEqual([{ id: c, loop_id: other.id }])
    expect(loopIdOfCard(db, c)).toBe(other.id)
  })

  it('only the owner bot or a person links; a helper or a stranger bot is refused', () => {
    const c = card('x')
    const { loop } = newLoop()
    addHelper(db, loop.id, LEGAL.slug, { actor: DEV })
    expect(code(() => linkCards(db, loop.id, [c], { actor: LEGAL }))).toBe('not_owner')
    expect(code(() => linkCards(db, loop.id, [c], { actor: STRANGER }))).toBe('not_owner')
    expect(code(() => linkCards(db, loop.id, [], { actor: DEV }))).toBe('invalid_input')
    expect(code(() => linkCards(db, loop.id, ['abc'], { actor: DEV }))).toBe('invalid_input')
    expect(linkCards(db, loop.id, ['#' + c], { actor: person(member) }).linked).toEqual([c])
  })

  it('unlinking a parent keeps its inherited children unless include_children is set', () => {
    const p = card('up'); const c = card('uc', { parent: p })
    const { loop } = newLoop()
    linkCards(db, loop.id, [p], { actor: DEV })
    expect(unlinkCard(db, loop.id, p, { actor: DEV }).unlinked).toEqual([p])
    expect(loopIdOfCard(db, c)).toBe(loop.id)
    linkCards(db, loop.id, [p], { actor: DEV })
    expect(unlinkCard(db, loop.id, p, { actor: DEV, includeChildren: true }).unlinked).toEqual([p, c])
    expect(loopIdOfCard(db, c)).toBeNull()
    expect(code(() => unlinkCard(db, loop.id, p, { actor: DEV }))).toBe('not_found')
  })
})

describe('linkInheritedLoop (new children join automatically)', () => {
  it('a new child of a linked card joins the same loop as system:inherit', () => {
    const p = card('ip')
    const { loop } = newLoop()
    linkCards(db, loop.id, [p], { actor: DEV })
    const c = card('new child', { parent: p })
    expect(linkInheritedLoop(db, c)).toBe(loop.id)
    expect(listLoopCardLinks(db, loop.id).find(l => l.objective_id === c)).toMatchObject({ linked_by: 'system:inherit', inherited_from: p })
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev).toMatchObject({ kind: 'card_linked', actor_type: 'system', actor: 'inherit', objective_id: c })
    // idempotent
    expect(linkInheritedLoop(db, c)).toBe(loop.id)
    expect(listLoopEvents(db, loop.id, { limit: 1 })[0].id).toBe(ev.id)
  })

  it('does nothing for a top-level card, a parent outside any loop, a parent in another workspace, or a closed loop', () => {
    expect(linkInheritedLoop(db, card('top'))).toBeNull()
    expect(linkInheritedLoop(db, card('orphan child', { parent: card('free parent') }))).toBeNull()
    const p = card('cross p')
    const { loop } = newLoop()
    linkCards(db, loop.id, [p], { actor: DEV })
    expect(linkInheritedLoop(db, card('cross child', { parent: p, workspace: OTHER_WS }))).toBeNull()
    db.prepare("UPDATE loops SET state = 'closed' WHERE id = ?").run(loop.id)
    expect(linkInheritedLoop(db, card('late child', { parent: p }))).toBeNull()
    expect(linkInheritedLoop(db, 99999999)).toBeNull()
  })

  it('never throws, even on a DB without the loops tables', () => {
    const bare = new Database(':memory:')
    bare.exec('CREATE TABLE objectives (id INTEGER PRIMARY KEY, parent_id INTEGER, workspace TEXT)')
    bare.exec('INSERT INTO objectives (id, parent_id, workspace) VALUES (1, NULL, \'w\'), (2, 1, \'w\')')
    expect(linkInheritedLoop(bare, 2)).toBeNull()
    bare.close()
  })

  it('a real insert path (workflow agent node) links its child card', () => {
    const home = card('workflow home', { status: 'working' })
    const { loop } = newLoop()
    linkCards(db, loop.id, [home], { actor: DEV })
    const id = createFlowAgentCard(db, {
      runId: 1, flowId: 1, flowName: 'f', nodeId: 'n', nodeLabel: null, iteration: null,
      workspace: WS, brief: 'do it', agent: null, budgetUsd: null, homeObjectiveId: home,
    })
    expect(loopIdOfCard(db, id)).toBe(loop.id)
  })
})

describe('helpers and handoff', () => {
  it('owner adds a helper; the helper posts helper_reply; a stranger bot cannot post', () => {
    const { loop } = newLoop()
    expect(addHelper(db, loop.id, LEGAL.slug, { actor: DEV }).added).toBe(true)
    expect(addHelper(db, loop.id, LEGAL.slug, { actor: DEV }).added).toBe(false)
    expect(code(() => addHelper(db, loop.id, DEV.slug, { actor: DEV }))).toBe('invalid_input')
    expect(code(() => addHelper(db, loop.id, 'x-bot', { actor: LEGAL }))).toBe('not_owner')
    expect(postLoopUpdate(db, loop.id, { actor: LEGAL, body: 'Contract reviewed' }).kind).toBe('helper_reply')
    expect(postLoopUpdate(db, loop.id, { actor: DEV, body: 'Done: A. Next: B.' }).kind).toBe('update')
    expect(code(() => postLoopUpdate(db, loop.id, { actor: STRANGER, body: 'hi' }))).toBe('not_allowed')
  })

  it('a helper may remove itself; a removed helper keeps its row and can no longer post', () => {
    const { loop } = newLoop()
    addHelper(db, loop.id, LEGAL.slug, { actor: DEV })
    expect(removeHelper(db, loop.id, LEGAL.slug, { actor: LEGAL }).removed).toBe(true)
    expect(activeHelpers(db, loop.id)).toEqual([])
    expect(db.prepare('SELECT removed_at FROM loop_bots WHERE loop_id = ?').get(loop.id)).toMatchObject({ removed_at: expect.any(String) })
    expect(code(() => postLoopUpdate(db, loop.id, { actor: LEGAL, body: 'still here?' }))).toBe('not_allowed')
    expect(code(() => removeHelper(db, loop.id, DEV.slug, { actor: STRANGER }))).toBe('not_owner')
    expect(addHelper(db, loop.id, LEGAL.slug, { actor: person(member) }).added).toBe(true)
  })

  it('handoff moves ownership; the old owner stays as a helper; the bot check is honoured', () => {
    const { loop } = newLoop()
    addHelper(db, loop.id, LEGAL.slug, { actor: DEV })
    expect(code(() => handoffLoop(db, loop.id, { actor: DEV, toBot: 'other-bot', checkBot: () => 'other-bot may not use ws-loops' }))).toBe('not_allowed')
    expect(code(() => handoffLoop(db, loop.id, { actor: LEGAL, toBot: LEGAL.slug }))).toBe('not_owner')
    expect(code(() => handoffLoop(db, loop.id, { actor: DEV, toBot: DEV.slug }))).toBe('invalid_input')
    const after = handoffLoop(db, loop.id, { actor: DEV, toBot: LEGAL.slug, note: 'This is legal work' })
    expect(after.owner_bot).toBe(LEGAL.slug)
    expect(activeHelpers(db, loop.id)).toEqual([DEV.slug])
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev.kind).toBe('handoff')
    expect(JSON.parse(ev.meta!)).toMatchObject({ from: DEV.slug, to: LEGAL.slug })
    expect(code(() => linkCards(db, loop.id, [card('after handoff')], { actor: DEV }))).toBe('not_owner')
    expect(postLoopUpdate(db, loop.id, { actor: DEV, body: 'helping now' }).kind).toBe('helper_reply')
    const dropped = handoffLoop(db, loop.id, { actor: person(member), toBot: 'third-bot', keepOldOwnerAsHelper: false })
    expect(dropped.owner_bot).toBe('third-bot')
    expect(activeHelpers(db, loop.id)).toEqual([DEV.slug])
  })
})

describe('updates and edits', () => {
  it('an update must be 1-2,000 chars; only bot events move last_bot_activity_at', () => {
    const { loop } = newLoop({ actor: person(member), ownerBot: DEV.slug })
    expect(code(() => postLoopUpdate(db, loop.id, { actor: DEV, body: '' }))).toBe('invalid_input')
    expect(code(() => postLoopUpdate(db, loop.id, { actor: DEV, body: 'x'.repeat(2001) }))).toBe('invalid_input')
    postLoopUpdate(db, loop.id, { actor: person(member), body: 'from a person' })
    expect(requireLoop(db, loop.id).last_bot_activity_at).toBeNull()
    postLoopUpdate(db, loop.id, { actor: DEV, body: 'from the bot' })
    const l = requireLoop(db, loop.id)
    expect(l.last_bot_activity_at).toBeTruthy()
    expect(l.last_activity_at).toBe(l.last_bot_activity_at)
  })

  it('a goal change writes goal_changed with the old and new goal', () => {
    const { loop } = newLoop()
    editLoop(db, loop.id, { actor: DEV, title: 'Renamed' })
    expect(kinds(loop.id)).toEqual(['created'])
    const l = editLoop(db, loop.id, { actor: DEV, goal: 'A narrower goal' })
    expect(l.goal).toBe('A narrower goal')
    const ev = listLoopEvents(db, loop.id, { limit: 1 })[0]
    expect(ev.kind).toBe('goal_changed')
    expect(JSON.parse(ev.meta!)).toMatchObject({ old_goal: 'The KB is rebuilt on the event log', new_goal: 'A narrower goal' })
    expect(code(() => editLoop(db, loop.id, { actor: LEGAL, goal: 'hijack' }))).toBe('not_owner')
    expect(code(() => editLoop(db, loop.id, { actor: DEV }))).toBe('invalid_input')
  })
})

// obj 904932: one short plain-language line per loop. Stored only (no model call), additive, optional.
describe('plain_summary (obj 904932)', () => {
  it('is stored on create, trimmed; a loop started without one has none', () => {
    expect(newLoop({ plainSummary: '  Memory search answers from one place.  ' }).loop.plain_summary).toBe('Memory search answers from one place.')
    expect(newLoop().loop.plain_summary).toBeNull()
    expect(newLoop({ plainSummary: '   ' }).loop.plain_summary).toBeNull()
  })

  it('is refused when too long or not text', () => {
    expect(code(() => newLoop({ plainSummary: 'x'.repeat(201) }))).toBe('invalid_input')
    expect(code(() => newLoop({ plainSummary: 42 }))).toBe('invalid_input')
    expect(newLoop({ plainSummary: 'x'.repeat(200) }).loop.plain_summary).toHaveLength(200)
  })

  it('can be set, changed and cleared by an edit, without a goal_changed line; other edits leave it alone', () => {
    const { loop } = newLoop()
    expect(editLoop(db, loop.id, { actor: DEV, plainSummary: 'One memory source.' }).plain_summary).toBe('One memory source.')
    expect(editLoop(db, loop.id, { actor: DEV, title: 'Renamed' }).plain_summary).toBe('One memory source.')
    expect(editLoop(db, loop.id, { actor: DEV, plainSummary: 'A single memory source.' }).plain_summary).toBe('A single memory source.')
    expect(kinds(loop.id)).toEqual(['created'])
    expect(editLoop(db, loop.id, { actor: DEV, plainSummary: '' }).plain_summary).toBeNull()
    expect(editLoop(db, loop.id, { actor: DEV, goal: 'A narrower goal' }).plain_summary).toBeNull()
    expect(code(() => editLoop(db, loop.id, { actor: LEGAL, plainSummary: 'hijack' }))).toBe('not_owner')
  })

  it('reaches the feed row and the loop detail; null when none was written', async () => {
    const { feedRow, loopStatuses, loopDetailFor } = await import('./feed.js')
    const viewer = { userId: installAdmin, role: 'admin', memberships: [], allow: null, bot: null }
    const withOne = newLoop({ plainSummary: 'Memory search answers from one place.' }).loop
    const without = newLoop().loop
    const infos = loopStatuses(db, [withOne, without])
    expect(feedRow(db, viewer, withOne, infos.get(withOne.id)!, new Map()).plain_summary).toBe('Memory search answers from one place.')
    expect(feedRow(db, viewer, without, infos.get(without.id)!, new Map()).plain_summary).toBeNull()
    expect(loopDetailFor(db, viewer, withOne)).toMatchObject({ plain_summary: 'Memory search answers from one place.', goal: 'The KB is rebuilt on the event log' })
    expect(loopDetailFor(db, viewer, without)).toMatchObject({ plain_summary: null, title: 'Knowledge base update' })
  })

  it('the column is additive: an older loops table gains it, and its rows read as no summary', () => {
    const old = new Database(':memory:')
    initLoopsSchema(old)
    old.exec('ALTER TABLE loops DROP COLUMN plain_summary')
    old.prepare("INSERT INTO loops (workspace, title, goal, state, owner_bot, origin_kind, created_at, updated_at) VALUES ('w', 'Old loop', 'g', 'open', 'dev', 'chat', 'x', 'x')").run()
    expect((old.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>).some(c => c.name === 'plain_summary')).toBe(false)
    initLoopsSchema(old)
    initLoopsSchema(old)
    const col = (old.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; type: string; notnull: number }>).find(c => c.name === 'plain_summary')
    expect(col).toMatchObject({ type: 'TEXT', notnull: 0 })
    expect(old.prepare('SELECT title, plain_summary FROM loops').get()).toEqual({ title: 'Old loop', plain_summary: null })
    old.close()
  })
})

describe('completeLoop and its refusals (§4)', () => {
  const OUT = [{ criterion: 'KB rebuilt', evidence: 'PR 1000 merged', card_ids: [1], pr_urls: ['https://github.com/o/r/pull/1000'] }]

  it('only the owner bot marks complete', () => {
    const { loop } = newLoop()
    expect(code(() => completeLoop(db, loop.id, { actor: person(installAdmin), summary: 's', outcomes: OUT }))).toBe('not_owner')
    expect(code(() => completeLoop(db, loop.id, { actor: LEGAL, summary: 's', outcomes: OUT }))).toBe('not_owner')
  })

  it('refuses with no summary or no outcome lines', () => {
    const { loop } = newLoop()
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: '', outcomes: OUT }))).toBe('invalid_input')
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: [] }))).toBe('invalid_input')
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: [{ criterion: 'x' }] }))).toBe('invalid_input')
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: [{ criterion: 'x', evidence: 'y', pr_urls: ['javascript:alert(1)'] }] }))).toBe('invalid_input')
  })

  it('refuses while a linked card is queued or running, naming the cards', () => {
    for (const status of ['queue', 'working', 'planning', 'ai_review']) {
      const c = card(`busy ${status}`, { status })
      const { loop } = newLoop({ title: `busy ${status}` })
      linkCards(db, loop.id, [c], { actor: DEV })
      const e = err(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }))
      expect(e.code).toBe('cards_running')
      expect(e.details.card_ids).toEqual([c])
    }
  })

  it('a soft-deleted card never blocks completion (F7)', () => {
    const gone = card('deleted while working', { status: 'working' })
    const { loop } = newLoop({ title: 'soft-deleted card' })
    linkCards(db, loop.id, [gone], { actor: DEV })
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }))).toBe('cards_running')
    db.prepare("UPDATE objectives SET deleted_at = datetime('now') WHERE id = ?").run(gone)
    expect(completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }).state).toBe('review')
  })

  it('refuses while an open decision sits on a linked card', () => {
    const c = card('asks', { status: 'review' })
    const { loop } = newLoop()
    linkCards(db, loop.id, [c], { actor: DEV })
    const d = Number(db.prepare("INSERT INTO decisions (objective_id, workspace, source, question) VALUES (?, ?, 'worker', 'Ship?')").run(c, WS).lastInsertRowid)
    const e = err(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }))
    expect(e.code).toBe('open_decisions')
    expect(e.details.decision_ids).toEqual([d])
    db.prepare("UPDATE decisions SET state = 'decided' WHERE id = ?").run(d)
    expect(completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }).state).toBe('review')
  })

  it('moves open → review with the summary and outcomes; finished and cancelled cards are fine', () => {
    const done = card('done one', { status: 'done' })
    const cancelled = card('dropped one', { status: 'cancelled' })
    const { loop } = newLoop()
    linkCards(db, loop.id, [done, cancelled], { actor: DEV })
    const l = completeLoop(db, loop.id, { actor: DEV, summary: 'Rebuilt the KB', outcomes: OUT })
    expect(l).toMatchObject({ state: 'review', completion_summary: 'Rebuilt the KB' })
    expect(JSON.parse(l.completion_outcomes!)).toEqual(OUT)
    expect(l.completed_at).toBeTruthy()
    expect(kinds(loop.id).slice(-1)).toEqual(['marked_complete'])
    expect(code(() => completeLoop(db, loop.id, { actor: DEV, summary: 's', outcomes: OUT }))).toBe('invalid_transition')
  })
})

describe('close / send back / drop / reopen (a person only, §4 + §10.2)', () => {
  const OUT = [{ criterion: 'c', evidence: 'e' }]
  function inReview(over: Partial<Parameters<typeof createLoop>[1]> = {}) {
    const { loop } = newLoop(over)
    return completeLoop(db, loop.id, { actor: DEV, summary: 'done', outcomes: OUT })
  }

  it('who may close: a workspace admin, the person who asked, an install admin — not a plain member, a bot or a key', () => {
    const l = inReview({ requestedByUserId: requester })
    expect(mayPersonCloseLoop(db, l, wsAdmin)).toBe(true)
    expect(mayPersonCloseLoop(db, l, requester)).toBe(true)
    expect(mayPersonCloseLoop(db, l, installAdmin)).toBe(true)
    expect(mayPersonCloseLoop(db, l, member)).toBe(false)
    expect(code(() => closeLoop(db, l.id, { actor: person(member) }))).toBe('not_allowed')
    expect(code(() => closeLoop(db, l.id, { actor: DEV }))).toBe('not_allowed')
    expect(code(() => closeLoop(db, l.id, { actor: { type: 'system', job: 'sweep' } }))).toBe('not_allowed')
    expect(code(() => closeLoop(db, l.id, { actor: { type: 'person', userId: installAdmin, keyId: 7, keyLabel: 'Grok' } }))).toBe('not_allowed')
    const closed = closeLoop(db, l.id, { actor: person(requester), note: 'Looks good' })
    expect(closed).toMatchObject({ state: 'closed', closed_by_user_id: requester, close_note: 'Looks good' })
    const act = db.prepare("SELECT metadata FROM activity_log WHERE metadata LIKE '%loop_closed%' ORDER BY id DESC LIMIT 1").get() as { metadata: string }
    expect(JSON.parse(act.metadata)).toMatchObject({ kind: 'loop_closed', loop_id: l.id, user_id: requester })
  })

  it('close works only from review', () => {
    const { loop } = newLoop()
    expect(code(() => closeLoop(db, loop.id, { actor: person(installAdmin) }))).toBe('invalid_transition')
  })

  it('send back needs a note, reopens the loop, counts the round and clears the completion', () => {
    const l = inReview()
    expect(code(() => sendBackLoop(db, l.id, { actor: person(wsAdmin) }))).toBe('invalid_input')
    const back = sendBackLoop(db, l.id, { actor: person(wsAdmin), note: 'The old notes were not migrated' })
    expect(back).toMatchObject({ state: 'open', sent_back_count: 1, completed_at: null, completion_summary: null, completion_outcomes: null })
    const ev = listLoopEvents(db, l.id, { limit: 1 })[0]
    expect(ev).toMatchObject({ kind: 'sent_back', body: 'The old notes were not migrated', actor_type: 'person', actor: String(wsAdmin) })
    expect(completeLoop(db, l.id, { actor: DEV, summary: 'now migrated', outcomes: OUT }).state).toBe('review')
    expect(sendBackLoop(db, l.id, { actor: person(wsAdmin), note: 'again' }).sent_back_count).toBe(2)
  })

  it('drop needs a note and works from open and from review; reopen brings it back', () => {
    const { loop } = newLoop()
    expect(code(() => dropLoop(db, loop.id, { actor: person(installAdmin) }))).toBe('invalid_input')
    const dropped = dropLoop(db, loop.id, { actor: person(installAdmin), note: 'Not doing this' })
    expect(dropped).toMatchObject({ state: 'dropped', close_note: 'Not doing this' })
    // a dropped loop is history: no updates, links or helpers until reopened
    expect(code(() => postLoopUpdate(db, loop.id, { actor: DEV, body: 'x' }))).toBe('not_active')
    expect(code(() => linkCards(db, loop.id, [card('late')], { actor: DEV }))).toBe('not_active')
    expect(code(() => reopenLoop(db, loop.id, { actor: DEV }))).toBe('not_allowed')
    const reopened = reopenLoop(db, loop.id, { actor: person(installAdmin), note: 'Back on' })
    expect(reopened).toMatchObject({ state: 'open', closed_at: null, close_note: null })
    expect(code(() => reopenLoop(db, loop.id, { actor: person(installAdmin) }))).toBe('invalid_transition')
    const r2 = inReview({ title: 'drop from review' })
    expect(dropLoop(db, r2.id, { actor: person(wsAdmin), note: 'no' }).state).toBe('dropped')
    expect(kinds(loop.id)).toEqual(['created', 'dropped', 'reopened'])
  })
})
