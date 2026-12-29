// obj 902316: the Feed page's paged loop feed (services/loops/feed-page.ts) on a real initDb() database.
// Proves: pinned = loops with an open decision (first page only, never repeated below), the paged
// list is open → ready for review → closed, each by last worked on, keyset-paged with no
// duplicates and no gaps, stable when a loop changes mid-scroll, and never wider than the viewer.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in feed tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-feed-page-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loops-feed-page'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../../db/index.js')
const { listPagedLoopFeed, decodeFeedPageCursor, encodeFeedPageCursor, PINNED_MAX } = await import('./feed-page.js')
const { LoopError } = await import('./core.js')
type Viewer = Parameters<typeof listPagedLoopFeed>[1]

const WS = 'ws-feed'
const OTHER = 'ws-feed-other'
let db: ReturnType<typeof getDb>
const ADMIN: Viewer = { userId: 1, role: 'admin', memberships: [], allow: null, bot: null }
const memberOf = (ws: string): Viewer => ({ userId: 2, role: 'member', memberships: [{ workspace: ws, role: 'member', objective_visibility: 'all' }], allow: null, bot: null })

/** A loop with a fixed "last worked on" time (minutes after a base), straight into the table. */
function loop(title: string, state: 'open' | 'review' | 'closed' | 'dropped', minute: number, over: { workspace?: string; owner?: string; requester?: number | null } = {}): number {
  const at = new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()
  return Number(db.prepare(
    `INSERT INTO loops (workspace, title, goal, state, owner_bot, requested_by_user_id, origin_kind, last_activity_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?)`,
  ).run(over.workspace ?? WS, title, `Goal of ${title}`, state, over.owner ?? 'dev-bot', over.requester ?? null, at, at, at).lastInsertRowid)
}
function touch(id: number, minute: number): void {
  db.prepare('UPDATE loops SET last_activity_at = ? WHERE id = ?').run(new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(), id)
}
function decideOnLoop(loopId: number, question = 'Approve it?', state = 'open'): number {
  return Number(db.prepare("INSERT INTO decisions (loop_id, workspace, source, state, question, options) VALUES (?, ?, 'bot', ?, ?, '[{\"key\":\"A\",\"label\":\"Yes\"},{\"key\":\"B\",\"label\":\"No\"}]')").run(loopId, WS, state, question).lastInsertRowid)
}
function decideOnCard(loopId: number, question: string): number {
  const card = Number(db.prepare("INSERT INTO objectives (title, status, type, workspace) VALUES ('Card', 'working', 'task', ?)").run(WS).lastInsertRowid)
  db.prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(card, loopId)
  return Number(db.prepare("INSERT INTO decisions (objective_id, workspace, source, state, question, options) VALUES (?, ?, 'worker', 'open', ?, '[{\"key\":\"A\",\"label\":\"Yes\"},{\"key\":\"B\",\"label\":\"No\"}]')").run(card, WS, question).lastInsertRowid)
}

/** Every page of the feed, following next_cursor. */
function walk(v: Viewer, limit: number, filters: Record<string, unknown> = {}) {
  const pages = []
  let cursor: string | null = null
  for (let i = 0; i < 100; i++) {
    const p = listPagedLoopFeed(db, v, { workspace: WS, limit, cursor, ...filters })
    pages.push(p)
    if (!p.next_cursor) break
    cursor = p.next_cursor
  }
  return pages
}
const titles = (rows: Array<{ title: string }>) => rows.map(r => r.title)

beforeAll(() => {
  initDb()
  db = getDb()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin'), (2, 'member', 'x', 'member')").run()
})

beforeEach(() => {
  db.exec('DELETE FROM loops; DELETE FROM loop_cards; DELETE FROM loop_bots; DELETE FROM loop_events; DELETE FROM decisions')
})

describe('ordering: open first, then ready for review, then closed, each by last worked on', () => {
  it('the first page is the newest open loops, closed and dropped last', () => {
    loop('closed new', 'closed', 50)
    loop('open old', 'open', 1)
    loop('review mid', 'review', 30)
    loop('open new', 'open', 40)
    loop('dropped mid', 'dropped', 20)
    loop('review new', 'review', 45)
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(titles(p.loops)).toEqual(['open new', 'open old', 'review new', 'review mid', 'closed new', 'dropped mid'])
    expect(p.loops.map(l => l.group)).toEqual(['active', 'active', 'review', 'review', 'closed', 'closed'])
    expect(p.next_cursor).toBeNull()
    expect(p.limit).toBe(20)
  })

  it('a closed loop worked on a minute ago still sorts after the oldest open loop', () => {
    loop('ancient open', 'open', 0)
    loop('fresh closed', 'closed', 59)
    expect(titles(listPagedLoopFeed(db, ADMIN, { workspace: WS }).loops)).toEqual(['ancient open', 'fresh closed'])
  })

  it('ties on time are broken by id, newest first', () => {
    const a = loop('tie a', 'open', 10)
    const b = loop('tie b', 'open', 10)
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS }).loops.map(l => l.id)).toEqual([b, a])
  })
})

describe('paging', () => {
  beforeEach(() => {
    // 7 open, 4 review, 6 closed/dropped = 17 loops, interleaved in time.
    for (let i = 0; i < 7; i++) loop(`open ${i}`, 'open', i * 3)
    for (let i = 0; i < 4; i++) loop(`review ${i}`, 'review', i * 3 + 1)
    for (let i = 0; i < 6; i++) loop(`closed ${i}`, i % 2 ? 'dropped' : 'closed', i * 3 + 2)
  })

  it('the first page holds only `limit` rows and a next_cursor', () => {
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 5 })
    expect(p.loops).toHaveLength(5)
    expect(titles(p.loops)).toEqual(['open 6', 'open 5', 'open 4', 'open 3', 'open 2'])
    expect(p.next_cursor).toEqual(expect.any(String))
    expect(decodeFeedPageCursor(p.next_cursor!)).toMatchObject({ g: 0 })
  })

  it('the next page carries on where the first stopped, across group boundaries', () => {
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 5 })
    const second = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 5, cursor: first.next_cursor })
    expect(titles(second.loops)).toEqual(['open 1', 'open 0', 'review 3', 'review 2', 'review 1'])
    expect(second.pinned).toBeNull()
    expect(second.pinned_total).toBeNull()
  })

  it('walking every page returns each loop exactly once, in the same order as one big page', () => {
    for (const size of [1, 2, 3, 4, 5, 7, 16, 17, 50]) {
      const pages = walk(ADMIN, size)
      const ids = pages.flatMap(p => p.loops.map(l => l.id))
      expect(new Set(ids).size, `limit ${size}`).toBe(ids.length)
      expect(ids, `limit ${size}`).toHaveLength(17)
      expect(pages.every(p => p.loops.length <= size)).toBe(true)
      expect(pages[pages.length - 1].next_cursor).toBeNull()
    }
    const one = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 50 }).loops.map(l => l.id)
    expect(walk(ADMIN, 4).flatMap(p => p.loops.map(l => l.id))).toEqual(one)
    // Closed loops are the tail.
    expect(one.slice(-6).every(id => ['closed', 'dropped'].includes((db.prepare('SELECT state FROM loops WHERE id = ?').get(id) as { state: string }).state))).toBe(true)
  })

  it('limit defaults to 20 and is capped at 50', () => {
    for (let i = 0; i < 60; i++) loop(`bulk ${i}`, 'open', 100 + i)
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS }).loops).toHaveLength(20)
    const big = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 500 })
    expect(big.loops).toHaveLength(50)
    expect(big.limit).toBe(50)
  })

  it('an exact page boundary at the end of the list has no next_cursor', () => {
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 17 })
    expect(p.loops).toHaveLength(17)
    expect(p.next_cursor).toBeNull()
  })
})

describe('cursor stability when loops change mid-scroll', () => {
  it('a loop already shown that gets new work moves above the cursor and is not sent again', () => {
    const ids = Array.from({ length: 6 }, (_, i) => loop(`open ${i}`, 'open', i))
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 3 })
    expect(first.loops.map(l => l.id)).toEqual([ids[5], ids[4], ids[3]])
    touch(ids[4], 59) // worked on again while the person scrolls
    const second = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 3, cursor: first.next_cursor })
    expect(second.loops.map(l => l.id)).toEqual([ids[2], ids[1], ids[0]])
    expect(second.next_cursor).toBeNull()
  })

  it('a loop not shown yet that gets new work moves above the cursor; the rest are neither skipped nor repeated', () => {
    const ids = Array.from({ length: 6 }, (_, i) => loop(`open ${i}`, 'open', i))
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 3 })
    touch(ids[1], 59)
    const second = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 3, cursor: first.next_cursor })
    expect(second.loops.map(l => l.id)).toEqual([ids[2], ids[0]])
    // A fresh first page (pull to refresh) shows it on top.
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 3 }).loops[0].id).toBe(ids[1])
  })

  it('a new loop started mid-scroll does not shift the pages after the cursor', () => {
    const ids = Array.from({ length: 4 }, (_, i) => loop(`open ${i}`, 'open', i))
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2 })
    loop('brand new', 'open', 59)
    const second = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2, cursor: first.next_cursor })
    expect(second.loops.map(l => l.id)).toEqual([ids[1], ids[0]])
  })

  it('the cursor still works after the loop it points at is deleted', () => {
    const ids = Array.from({ length: 4 }, (_, i) => loop(`open ${i}`, 'open', i))
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2 })
    db.prepare('DELETE FROM loops WHERE id = ?').run(ids[2])
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2, cursor: first.next_cursor }).loops.map(l => l.id)).toEqual([ids[1], ids[0]])
  })
})

describe('pinned: loops that need a decision', () => {
  it('a loop with an open decision is pinned on the first page and not repeated in the list', () => {
    const plain = loop('plain', 'open', 5)
    const asked = loop('asked', 'open', 1)
    decideOnLoop(asked, 'Raise the price?')
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(p.pinned!.map(l => l.id)).toEqual([asked])
    expect(p.pinned![0]).toMatchObject({ open_decisions: 1, display_status: 'needs_you', decision: { question: 'Raise the price?' } })
    expect(p.pinned_total).toBe(1)
    expect(p.loops.map(l => l.id)).toEqual([plain])
    expect(walk(ADMIN, 1).flatMap(x => x.loops.map(l => l.id))).not.toContain(asked)
  })

  it('a decision on one of the loop\'s cards pins it too', () => {
    const l = loop('card asks', 'open', 1)
    decideOnCard(l, 'Merge without a deploy?')
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(p.pinned!.map(x => x.id)).toEqual([l])
    expect(p.pinned![0].decision?.question).toBe('Merge without a deploy?')
  })

  it('pinned are ordered by their newest open decision; decided or withdrawn ones do not pin', () => {
    const a = loop('a', 'open', 1)
    const b = loop('b', 'open', 2)
    const c = loop('c', 'open', 3)
    decideOnLoop(b)
    decideOnLoop(a)
    decideOnLoop(c, 'done already', 'decided')
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(p.pinned!.map(x => x.id)).toEqual([a, b])
    expect(p.loops.map(x => x.id)).toEqual([c])
  })

  it('a closed loop with a stray open decision stays with the closed loops', () => {
    const l = loop('closed asks', 'closed', 1)
    decideOnLoop(l)
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(p.pinned).toEqual([])
    expect(p.loops.map(x => x.id)).toEqual([l])
  })

  it('pinned is capped, with the full count beside it', () => {
    for (let i = 0; i < PINNED_MAX + 3; i++) decideOnLoop(loop(`asks ${i}`, 'open', i))
    const p = listPagedLoopFeed(db, ADMIN, { workspace: WS })
    expect(p.pinned).toHaveLength(PINNED_MAX)
    expect(p.pinned_total).toBe(PINNED_MAX + 3)
  })

  it('a loop that gets a decision mid-scroll leaves the paged list (it is pinned on the next refresh)', () => {
    const ids = Array.from({ length: 4 }, (_, i) => loop(`open ${i}`, 'open', i))
    const first = listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2 })
    decideOnLoop(ids[1])
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS, limit: 2, cursor: first.next_cursor }).loops.map(l => l.id)).toEqual([ids[0]])
    expect(listPagedLoopFeed(db, ADMIN, { workspace: WS }).pinned!.map(l => l.id)).toEqual([ids[1]])
  })
})

describe('filters and visibility', () => {
  it('owner bot and requester narrow both the pinned and the paged list', () => {
    // obj 905148: a goal is pinned for the person whose decision it holds (here the admin, user 1).
    const mine = loop('mine', 'open', 1, { owner: 'cto-bot', requester: 1 })
    const asked = loop('mine asks', 'open', 2, { owner: 'cto-bot', requester: 1 })
    decideOnLoop(asked)
    loop('other', 'open', 3, { owner: 'dev-bot', requester: 2 })
    decideOnLoop(loop('other asks', 'open', 4, { owner: 'dev-bot', requester: 2 }))
    const byBot = listPagedLoopFeed(db, ADMIN, { workspace: WS, ownerBot: 'cto-bot' })
    expect(byBot.pinned!.map(l => l.id)).toEqual([asked])
    expect(byBot.loops.map(l => l.id)).toEqual([mine])
    const byPerson = listPagedLoopFeed(db, ADMIN, { workspace: WS, requestedBy: 1 })
    expect(byPerson.pinned!.map(l => l.id)).toEqual([asked])
    expect(byPerson.loops.map(l => l.id)).toEqual([mine])
  })

  it('a member sees only their workspace; a loop elsewhere never shows, pinned or paged', () => {
    const here = loop('here', 'open', 1)
    const there = loop('there', 'open', 2, { workspace: OTHER })
    db.prepare("INSERT INTO decisions (loop_id, workspace, source, state, question, options) VALUES (?, ?, 'bot', 'open', 'x', '[{\"key\":\"A\",\"label\":\"Yes\"},{\"key\":\"B\",\"label\":\"No\"}]')").run(there, OTHER)
    const p = listPagedLoopFeed(db, memberOf(WS), {})
    expect(p.loops.map(l => l.id)).toEqual([here])
    expect(p.pinned).toEqual([])
    expect(listPagedLoopFeed(db, memberOf(WS), { workspace: OTHER })).toMatchObject({ loops: [], pinned: [], next_cursor: null })
  })

  it('a cursor is opaque and checked: garbage decodes to null', () => {
    expect(decodeFeedPageCursor('nope')).toBeNull()
    expect(decodeFeedPageCursor(Buffer.from('[9,"x",1]').toString('base64url'))).toBeNull()
    expect(decodeFeedPageCursor(Buffer.from('[0,"x",-1]').toString('base64url'))).toBeNull()
    const c = { g: 2, t: '2026-12-01T00:00:00.000Z', id: 7 }
    expect(decodeFeedPageCursor(encodeFeedPageCursor(c))).toEqual(c)
  })

  it('a non-empty cursor that does not decode is a 400, never a silent page 1 (F7)', () => {
    loop('cursor check', 'open', 1)
    for (const bad of ['nope', Buffer.from('[9,"x",1]').toString('base64url')]) {
      let thrown: unknown = null
      try { listPagedLoopFeed(db, memberOf(WS), { cursor: bad }) } catch (e) { thrown = e }
      expect(thrown).toBeInstanceOf(LoopError)
      expect((thrown as InstanceType<typeof LoopError>).code).toBe('invalid_input')
      expect((thrown as InstanceType<typeof LoopError>).status).toBe(400)
    }
    // No cursor (or an empty one) is still the first page.
    expect(listPagedLoopFeed(db, memberOf(WS), { cursor: '' }).pinned).not.toBeNull()
  })
})
