/**
 * Loop timeline → the event log (obj 902220, docs/design/LOOPS.md §13).
 *
 * Drives the REAL loops service (create, link, update, complete, close) on an
 * initDb() database, runs the ingester, and checks the event rows: kind, who,
 * when, workspace file, card link, idempotency, and that memory search finds
 * the loop history.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-loops-'))
process.env.DB_PATH = path.join(TMP, 'main.db')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memlog-loops'
process.env.TRANSCRIPT_DIR = TMP

const { initDb, getDb } = await import('../../../db/index.js')
const { closeMemoryStore, withMemoryReader } = await import('../store.js')
const { runTableIngester } = await import('./driver.js')
const { TABLE_INGESTERS } = await import('./tick.js')
const { loopEventsIngester, mapLoopEvent } = await import('./sources-loops.js')
const { makeContext } = await import('./core.js')
const { searchMemory } = await import('../search.js')
const loops = await import('../../loops/index.js')
const { LOOP_EVENT_KINDS } = await import('../../../../../shared/loops.js')
const { MEMORY_EVENT_KIND_GROUPS, loopMemoryKind } = await import('../../../../../shared/memory-log.js')

type Db = ReturnType<typeof getDb>
type EvRow = { id: number; uid: string; kind: string; actor_type: string; actor: string; occurred_at: string; card_id: number | null; decision_id: number | null; title: string; body: string; raw_ref: string; meta: string }

const DEV = { type: 'bot' as const, slug: 'operation-kit-dev' }
let db: Db
let admin = 0
let alphaCard = 0
let run = 0

function events(ws: string): EvRow[] {
  return withMemoryReader(ws, d => d.prepare('SELECT * FROM events ORDER BY id').all() as EvRow[], [])
}
function loopEvents(ws: string, loopId: number): EvRow[] {
  return events(ws).filter(e => JSON.parse(e.meta).loop_id === loopId)
}
function card(title: string, ws: string): number {
  return Number(db.prepare(`INSERT INTO objectives (title, workspace, project, status, type) VALUES (?, ?, 'demo', 'working', 'task')`).run(title, ws).lastInsertRowid)
}
function ingest() {
  return runTableIngester(db, loopEventsIngester)
}

beforeAll(() => {
  initDb()
  db = getDb()
  for (const [slug, name] of [['alpha', 'Alpha'], ['beta', 'Beta']]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(slug, name)
  admin = Number(db.prepare(`INSERT INTO users (username, password_hash, role) VALUES ('operator', 'x', 'admin')`).run().lastInsertRowid)
  alphaCard = card('Rebuild the KB index', 'alpha')
})

afterAll(() => {
  closeMemoryStore()
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  // loop_events is append-only (no DELETE), so each test reads a fresh memory folder
  // from cursor 0 and checks only the loops it made.
  closeMemoryStore()
  run++
  process.env.CC_MEMORY_DIR = path.join(TMP, `memory-${run}`)
  db.prepare('DELETE FROM memory_ingest_cursors').run()
  db.prepare('DELETE FROM memory_ingest_errors').run()
  db.prepare('DELETE FROM loop_cards').run()
})

describe('loop.* kinds', () => {
  it('the loop group lists exactly the loop_events kinds', () => {
    expect([...MEMORY_EVENT_KIND_GROUPS.loop].sort()).toEqual(LOOP_EVENT_KINDS.map(k => `loop.${k}`).sort())
    for (const k of LOOP_EVENT_KINDS) expect(loopMemoryKind(k)).toBe(`loop.${k}`)
    expect(loopMemoryKind('nope')).toBeNull()
    expect(loopMemoryKind('loop.update')).toBeNull()
    expect(loopMemoryKind(null)).toBeNull()
  })

  it('the ingester runs in the live tick (and so in the backfill)', () => {
    expect(TABLE_INGESTERS).toContain(loopEventsIngester)
  })
})

describe('loop_events ingester', () => {
  it('writes one loop.* event per timeline row into the loop workspace file, with who, when and source', () => {
    const { loop } = loops.createLoop(db, { actor: DEV, workspace: 'alpha', title: 'Knowledge base update', goal: 'The KB is rebuilt on the event log', originKind: 'chat' })
    loops.linkCards(db, loop.id, [alphaCard], { actor: DEV })
    loops.postLoopUpdate(db, loop.id, { actor: DEV, body: 'Done: index rebuilt. Pending: zephyrquartz backfill. Next: verify.' })
    db.prepare(`UPDATE objectives SET status = 'done' WHERE id = ?`).run(alphaCard)
    loops.completeLoop(db, loop.id, { actor: DEV, summary: 'Rebuilt and verified.', outcomes: [{ criterion: 'Index rebuilt', evidence: 'PR merged' }] })
    loops.closeLoop(db, loop.id, { actor: { type: 'person', userId: admin } })

    const r = ingest()
    expect(r.failed).toBe(false)
    expect(r.errors).toBe(0)

    const evs = loopEvents('alpha', loop.id)
    const source = loops.listLoopEvents(db, loop.id, { limit: 200 }).reverse()
    expect(evs.map(e => e.kind)).toEqual(source.map(e => `loop.${e.kind}`))
    expect(evs.map(e => e.kind)).toEqual(expect.arrayContaining(['loop.created', 'loop.card_linked', 'loop.update', 'loop.marked_complete', 'loop.closed']))
    expect(evs.map(e => e.uid)).toEqual(source.map(e => `loop_events:${e.id}`))
    expect(evs.map(e => e.raw_ref)).toEqual(source.map(e => `table:loop_events#${e.id}`))

    const created = evs.find(e => e.kind === 'loop.created')!
    expect(created).toMatchObject({ actor_type: 'bot', actor: 'bot:operation-kit-dev' })
    expect(created.title).toContain(`Loop L-${loop.id} "Knowledge base update"`)
    expect(JSON.parse(created.meta)).toMatchObject({ source: 'loop_events', workspace: 'alpha', loop_id: loop.id, loop_kind: 'created', owner_bot: 'operation-kit-dev' })

    const linked = evs.find(e => e.kind === 'loop.card_linked')!
    expect(linked.card_id).toBe(alphaCard)
    expect(linked.title).toContain(`(card #${alphaCard})`)

    const update = evs.find(e => e.kind === 'loop.update')!
    expect(update.body).toContain('zephyrquartz')
    expect(update.occurred_at).toBe(new Date(source.find(e => e.kind === 'update')!.at).toISOString())

    const closed = evs.find(e => e.kind === 'loop.closed')!
    expect(closed).toMatchObject({ actor_type: 'person', actor: `user:${admin}` })

    // Nothing landed in another workspace.
    expect(loopEvents('beta', loop.id)).toHaveLength(0)
  })

  it('is idempotent: a re-run from cursor 0 writes nothing new, and the cursor moves past every row', () => {
    const { loop } = loops.createLoop(db, { actor: DEV, workspace: 'alpha', title: 'Idempotent loop', goal: 'g', originKind: 'chat' })
    ingest()
    const n = events('alpha').length
    expect(ingest().rows).toBe(0)
    db.prepare('DELETE FROM memory_ingest_cursors').run()
    const again = ingest()
    expect(again.errors).toBe(0)
    expect(events('alpha').length).toBe(n)
    expect(loopEvents('alpha', loop.id)).toHaveLength(1)
  })

  it('memory search finds loop history, by words and by the loop group', () => {
    const { loop } = loops.createLoop(db, { actor: DEV, workspace: 'alpha', title: 'Granola calls in memory', goal: 'Calls are searchable', originKind: 'chat' })
    loops.postLoopUpdate(db, loop.id, { actor: DEV, body: 'Pending: the quillfeather importer still drops speaker names.' })
    ingest()
    const scope = { workspace: 'alpha', cards: { kind: 'all' as const }, restricted: false }
    const byWords = searchMemory(scope, { q: 'quillfeather' }).hits
    expect(byWords.map(h => h.kind)).toEqual(['loop.update'])
    const byGroup = searchMemory(scope, { q: 'Granola', kinds: 'loop' }).hits
    expect(byGroup.map(h => h.kind)).toContain('loop.created')
    expect(searchMemory({ ...scope, workspace: 'beta' }, { q: 'quillfeather' }).hits).toHaveLength(0)
  })

  it('keeps card_id only while the card still lives in the loop workspace', () => {
    const { loop } = loops.createLoop(db, { actor: DEV, workspace: 'alpha', title: 'Moving card loop', goal: 'g', originKind: 'chat' })
    const moving = card('Card that moves', 'alpha')
    loops.linkCards(db, loop.id, [moving], { actor: DEV })
    db.prepare(`UPDATE objectives SET workspace = 'beta' WHERE id = ?`).run(moving)
    ingest()
    const linked = loopEvents('alpha', loop.id).find(e => e.kind === 'loop.card_linked')!
    expect(linked.card_id).toBeNull()
    expect(linked.title).not.toContain(`#${moving}`)
    expect(JSON.parse(linked.meta).card_elsewhere).toBe(true)
  })

  it('skips (and counts) rows it cannot place: unknown kind, unknown workspace, missing loop, bad actor', () => {
    const ctx = makeContext(db)
    const base = { id: 1, loop_id: 1, at: '2026-12-04T10:00:00.000Z', actor_type: 'bot', actor: 'operation-kit-dev', kind: 'update', body: 'x', l_workspace: 'alpha', l_title: 'T', l_owner_bot: 'operation-kit-dev' }
    expect(Array.isArray(mapLoopEvent(base, ctx))).toBe(true)
    expect(mapLoopEvent({ ...base, kind: 'brand_new_kind' }, ctx)).toEqual({ skip: 'unknown_kind' })
    expect(mapLoopEvent({ ...base, l_workspace: 'no-such-ws' }, ctx)).toEqual({ skip: 'no_workspace' })
    expect(mapLoopEvent({ ...base, l_workspace: null }, ctx)).toEqual({ skip: 'no_workspace' })
    expect(mapLoopEvent({ ...base, actor_type: 'person', actor: 'not-a-number' }, ctx)).toEqual({ skip: 'no_actor' })
    expect(mapLoopEvent({ ...base, actor: 'Bad Slug!' }, ctx)).toEqual({ skip: 'no_actor' })
    expect(mapLoopEvent({ ...base, at: 'garbage' }, ctx)).toEqual({ skip: 'bad_time' })
    const sys = mapLoopEvent({ ...base, actor_type: 'system', actor: 'loops-sweep', kind: 'stuck' }, ctx)
    expect(Array.isArray(sys) && sys[0].event).toMatchObject({ kind: 'loop.stuck', actor_type: 'system', actor: 'system:loops-sweep' })
  })
})
