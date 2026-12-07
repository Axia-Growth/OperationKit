/**
 * obj 902188 — the nightly pointer pass (docs/design/EVENT-LOG-MEMORY.md §11).
 *
 * Real main DB (temp file), a temp memory folder (CC_MEMORY_DIR) and two temp
 * knowledge bases: nothing here touches a live vault or a live routine. Proves:
 *   1. INCREMENTAL: N historical events + K new ones → the second run reads
 *      exactly the K new rows (cursor), and the notes it leaves are byte-for-byte
 *      what a full rebuild over the whole log writes.
 *   2. DEDUPE: a duplicate event (same uid), a second event stating the same fact
 *      (same status twice, same PR merged twice, a late older copy) and a re-run
 *      of the same window never add a second line; a card reopened and finished
 *      again is a new fact and does get one.
 *   3. FULL REBUILD: an explicit path that heals reworded server lines and resets
 *      the cursor; it is also taken on a first run and when the log is behind
 *      the cursor, but the nightly default stays incremental.
 *   4. OLD OPEN-LOOPS LIST: an open-loops.md left in the bot folder is never read
 *      or written (the derived block was removed in obj 902226; loops live in the
 *      database, docs/design/LOOPS.md).
 *   5. PRIVACY: a client call is written as a pointer (type + id), never its
 *      title, company, attendees or transcript; a restricted call is not seen.
 *   6. OFF BY DEFAULT: no switch row = no nightly run and no write; one nightly
 *      run per UTC day; the routine inventory only reads the routines table.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-consolidate-'))
const TMP_DB = path.join(TMP, 'main.db')
const KB = path.join(TMP, 'kb')
const KB2 = path.join(TMP, 'kb-rebuild')
const MEM = path.join(TMP, 'memory')
process.env.DB_PATH = TMP_DB
process.env.CC_MEMORY_DIR = MEM
process.env.JWT_SECRET = 'test-secret-consolidate-xxxxxxxxx'
process.env.AGENT_CHAT_PROVIDER = 'demo'
delete process.env.CC_MEMORY_CONSOLIDATE_ENABLED
delete process.env.CC_MEMORY_INDEX_ENABLED

const { initDb, getDb } = await import('../../db/index.js')
const { createWorkspace } = await import('../workspaces.js')
const { grantBotWorkspace } = await import('../agent-chat/bot-workspaces.js')
const { appendEvents, appendCall, closeMemoryStore } = await import('./store.js')
const { DERIVED_NOTES_SETTING, citedEventIds } = await import('./derived-notes.js')
const { rebuildBotNotesFor } = await import('./rebuild-notes.js')
const {
  CONSOLIDATE_HOUR_SETTING, CONSOLIDATE_SETTING, claimNightlyRun, consolidateEnabled, finishRun,
  inventoryResummarizingRoutines, readSyncCursor, runConsolidation, runNightlyTick, syncBotNotes,
} = await import('./consolidate.js')
type MemoryEventInput = import('../../../../shared/memory-log.js').MemoryEventInput
type NormalizedCall = import('../../../../shared/memory-log.js').NormalizedCall

const OK = 'operationkit'
const EXAMPLE = 'your-org'
const DEV = 'operation-kit-dev'
const ADMIN = 1
const DIR = `workspaces/${OK}/bots/${DEV}`
/** The old per-bot list (obj 902226 removed it): left in the vault as history, never touched. */
const L_REL = `${DIR}/open-loops.md`
const J_REL = `${DIR}/journal.md`
const P_REL = `${DIR}/profile.md`
const BOTS = [{ slug: DEV, name: 'Operation Kit Dev' }]
const T1 = new Date('2026-12-03T12:00:00Z')
const T2 = new Date('2026-12-04T12:00:00Z')

const NEON = 902150 // review → merged + done in phase 2
const LOCK = 902160 // working, decision raised → decided in phase 2
const AIREV = 902170 // in AI review
const NOISE = 902400 // NOT the bot's card: lots of history
const LATE = 902180 // added to the board in a later test

const ID: Record<string, number> = {}
let seq = 0
function add(ws: string, name: string, e: Omit<MemoryEventInput, 'uid' | 'actor_type'> & { actor_type?: MemoryEventInput['actor_type']; uid?: string }): number {
  const [r] = appendEvents(ws, [{ uid: `fixture:${ws}:${name}:${++seq}`, actor_type: 'system', ...e } as MemoryEventInput])
  ID[name] = r.id
  return r.id
}
const status = (name: string, card: number, at: string, from: string | null, to: string, ws = OK) =>
  add(ws, name, { occurred_at: at, kind: from ? 'card.status' : 'card.created', card_id: card, title: `Card #${card} ${from ?? 'created'} → ${to}`, meta: from ? { from, to } : { to } })

/** N historical events: the bot's three cards plus a long history on a card it does not own. */
function seedHistory(): void {
  status('neon.created', NEON, '2026-12-01T09:00:00Z', null, 'queue')
  add(OK, 'neon.audit', { occurred_at: '2026-12-01T09:00:01Z', kind: 'card.audit', card_id: NEON, title: 'audit', meta: { title_snapshot: 'Neon stays off until a person turns it on' } })
  status('neon.working', NEON, '2026-12-01T10:00:00Z', 'queue', 'working')
  add(OK, 'neon.pr', { occurred_at: '2026-12-02T11:00:00Z', kind: 'card.pr', card_id: NEON, title: 'PR linked', meta: { to: 'open', pr_number: 988 } })
  status('neon.review', NEON, '2026-12-02T12:00:00Z', 'working', 'review')
  status('lock.created', LOCK, '2026-12-01T08:00:00Z', null, 'queue')
  status('lock.working', LOCK, '2026-12-01T08:30:00Z', 'queue', 'working')
  add(OK, 'lock.decision', { occurred_at: '2026-12-03T09:40:00Z', kind: 'decision.raised', card_id: LOCK, decision_id: 41, title: 'Merge PR 990 now or wait for the freeze?' })
  status('airev.created', AIREV, '2026-12-03T07:00:00Z', null, 'queue')
  status('airev.ai', AIREV, '2026-12-03T10:00:00Z', 'queue', 'ai_review')
  for (let i = 0; i < 40; i++) {
    add(OK, `noise.${i}`, { occurred_at: `2026-12-02T${String(10 + (i % 10)).padStart(2, '0')}:${String(i).padStart(2, '0')}:00Z`, kind: 'card.audit', card_id: NOISE, title: `noise ${i}` })
  }
  status('other.created', 903000, '2026-12-01T08:00:00Z', null, 'queue', EXAMPLE)
}

/** K new events on 2026-12-04: three journal-worthy ones on the bot's cards, plus noise. */
const K_NEW = 6
function seedNew(): void {
  add(OK, 'neon.merged', { occurred_at: '2026-12-04T08:00:00Z', kind: 'card.pr', card_id: NEON, title: 'PR merged', meta: { from: 'open', to: 'merged', pr_number: 988 } })
  status('neon.done', NEON, '2026-12-04T08:05:00Z', 'review', 'done')
  add(OK, 'lock.decided', { occurred_at: '2026-12-04T09:00:00Z', kind: 'decision.decided', card_id: LOCK, decision_id: 41, title: 'Decision on card #902160: Merge PR 990 now or wait for the freeze? → Merge now', meta: { chosen: 'A', chosen_label: 'Merge now' } })
  for (let i = 0; i < 3; i++) add(OK, `noise.new.${i}`, { occurred_at: `2026-12-04T10:0${i}:00Z`, kind: 'card.audit', card_id: NOISE, title: `noise new ${i}` })
}

const setSetting = (key: string, v: string | null) => {
  const db = getDb()
  if (v === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, v)
}
const abs = (root: string, rel: string) => path.join(root, rel)
const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(abs(root, rel)), { recursive: true })
  fs.writeFileSync(abs(root, rel), text)
}
const read = (rel: string, root = KB) => fs.readFileSync(abs(root, rel), 'utf8')
const PROFILE = '# Operation Kit Dev profile\n\n- 2026-12-01: Always open a PR. [src: none]\n'
const sync = (over: Parameters<typeof syncBotNotes>[1] = {}) => syncBotNotes(DEV, { kbRoot: KB, chatBots: BOTS, now: T2, ...over })
/** What a full rebuild over the whole log writes, computed into an untouched second knowledge base. */
function fullRebuild(now = T2): { journal: string } {
  fs.rmSync(KB2, { recursive: true, force: true })
  write(KB2, P_REL, PROFILE)
  const r = rebuildBotNotesFor(DEV, OK, { kbRoot: KB2, chatBots: BOTS, now, dryRun: true })
  if (!r.ok) throw new Error(r.reason)
  return { journal: r.journal.text }
}
const journalLinesFor = (text: string, eventId: number) => text.split('\n').filter(l => citedEventIds(l).has(eventId))
const countMatching = (text: string, re: RegExp) => text.split('\n').filter(l => re.test(l)).length

function resetLog(): void {
  closeMemoryStore()
  fs.rmSync(MEM, { recursive: true, force: true })
  for (const k of Object.keys(ID)) delete ID[k]
}

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')").run(ADMIN)
  createWorkspace({ slug: OK, name: 'Operation Kit' })
  createWorkspace({ slug: EXAMPLE, name: 'Example Growth' })
  for (const ws of [OK, EXAMPLE]) grantBotWorkspace(DEV, ws, 'operator')
  const card = db.prepare('INSERT INTO objectives (id, title, workspace, status, agent_context) VALUES (?, ?, ?, ?, ?)')
  card.run(NEON, 'Neon card (board title)', OK, 'working', DEV)
  card.run(LOCK, 'Fix the deploy lock', OK, 'working', DEV)
  card.run(AIREV, 'Tidy the reviewer prompt', OK, 'working', DEV)
  card.run(NOISE, 'Someone else\'s card', OK, 'working', 'general')
})

afterAll(() => {
  closeMemoryStore()
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetLog()
  seedHistory()
  const db = getDb()
  db.prepare('DELETE FROM memory_sync_cursors').run()
  db.prepare('DELETE FROM memory_sync_runs').run()
  db.prepare('DELETE FROM objectives WHERE id = ?').run(LATE)
  fs.rmSync(KB, { recursive: true, force: true })
  for (const ws of [OK, EXAMPLE]) fs.mkdirSync(path.join(KB, 'workspaces', ws), { recursive: true })
  write(KB, P_REL, PROFILE)
  setSetting(DERIVED_NOTES_SETTING, DEV)
  for (const k of [CONSOLIDATE_SETTING, CONSOLIDATE_HOUR_SETTING]) setSetting(k, null)
})

describe('1. incremental: only the K new events are read, and the notes match a full rebuild', () => {
  it('first run builds from the whole log; the second reads exactly K rows from the cursor', () => {
    const N = Object.keys(ID).filter(k => k !== 'other.created').length // events in the OK file (ids 1..N)
    const first = sync({ now: T1 })
    expect(first).toMatchObject({ mode: 'rebuild', reason: 'first_run', workspace: OK, from_event_id: 0 })
    const cursor1 = readSyncCursor(getDb(), OK, DEV)!
    expect(cursor1.through_event_id).toBe(N) // every OK-file event: the cursor is the end of the log
    expect(cursor1.last_mode).toBe('rebuild')

    seedNew()
    const second = sync()
    expect(second).toMatchObject({ mode: 'incremental', reason: null, from_event_id: N, through_event_id: N + K_NEW, more: false })
    expect(second.events_read).toBe(K_NEW)
    expect(second.cards_touched).toBe(2) // NEON + LOCK; the noise card is not the bot's
    expect(second.journal_added).toBe(3)
    expect(readSyncCursor(getDb(), OK, DEV)!.through_event_id).toBe(N + K_NEW)

    const journal = read(J_REL)
    expect(journal).toContain(`PR 988 merged for #${NEON}`)
    expect(journal).toContain(`#${NEON} Neon stays off until a person turns it on done.`)
    expect(journal).toContain(`decision 41 on #${LOCK} decided: Merge now`)

    // Consistent: byte-for-byte what a full rebuild over the whole log writes.
    expect(read(J_REL)).toBe(fullRebuild().journal)
  })

  it('a run with nothing new reads nothing and rewrites nothing', () => {
    sync({ now: T1 })
    seedNew()
    sync()
    const before = { j: read(J_REL), jm: fs.statSync(abs(KB, J_REL)).mtimeMs }
    const again = sync()
    expect(again).toMatchObject({ mode: 'incremental', events_read: 0, journal_added: 0 })
    expect(read(J_REL)).toBe(before.j)
    expect(fs.statSync(abs(KB, J_REL)).mtimeMs).toBe(before.jm)
  })

  it('new events only on cards the bot does not own add nothing, and it still matches a full rebuild', () => {
    sync({ now: T1 })
    seedNew()
    sync()
    const journal = read(J_REL)
    for (let i = 0; i < 5; i++) add(OK, `noise.more.${i}`, { occurred_at: `2026-12-04T11:0${i}:00Z`, kind: 'card.audit', card_id: NOISE, title: 'more noise' })
    const r = sync()
    expect(r).toMatchObject({ mode: 'incremental', events_read: 5, cards_touched: 0, journal_added: 0 })
    expect(read(J_REL)).toBe(journal)
    expect(read(J_REL)).toBe(fullRebuild().journal)
  })

  it('reads in batches: a small batch leaves more: true and the next call carries on from the cursor', () => {
    sync({ now: T1 })
    const from = readSyncCursor(getDb(), OK, DEV)!.through_event_id
    seedNew()
    const a = sync({ batch: 4 })
    expect(a).toMatchObject({ events_read: 4, more: true, from_event_id: from, through_event_id: from + 4 })
    const b = sync({ batch: 4 })
    expect(b).toMatchObject({ events_read: 2, more: false, from_event_id: from + 4, through_event_id: from + 6 })
    expect(read(J_REL)).toBe(fullRebuild().journal)
    // runConsolidation loops the batches itself.
    expect(runConsolidation({ kbRoot: KB, chatBots: BOTS, now: T2, skipIndex: true }).bots.map(x => x.events_read)).toEqual([0])
  })
})

describe('2. duplicate events and repeated facts never make a second line', () => {
  it('the same uid twice is stored once; the same fact from another event is written once', () => {
    sync({ now: T1 })
    seedNew()
    sync()
    const done = ID['neon.done']
    // Exact duplicate: the store refuses the second copy (ON CONFLICT(uid) DO NOTHING).
    const uid = `fixture:${OK}:dup-done`
    appendEvents(OK, [{ uid, actor_type: 'system', occurred_at: '2026-12-04T08:06:00Z', kind: 'card.status', card_id: NEON, title: 'done again', meta: { from: 'review', to: 'done' } }])
    appendEvents(OK, [{ uid, actor_type: 'system', occurred_at: '2026-12-04T08:06:00Z', kind: 'card.status', card_id: NEON, title: 'done again', meta: { from: 'review', to: 'done' } }])
    // Same facts from other sources (new uids): done again with no move in between, the PR merged again, the decision decided again.
    add(OK, 'neon.done.audit', { occurred_at: '2026-12-04T08:07:00Z', kind: 'card.status', card_id: NEON, title: 'audit says done', meta: { from: 'done', to: 'done' } })
    add(OK, 'neon.merged.webhook', { occurred_at: '2026-12-04T08:01:00Z', kind: 'card.pr', card_id: NEON, title: 'webhook: merged', meta: { to: 'merged', pr_number: 988 } })
    add(OK, 'lock.decided.again', { occurred_at: '2026-12-04T09:01:00Z', kind: 'decision.decided', card_id: LOCK, decision_id: 41, title: 'decided', meta: { chosen: 'A', chosen_label: 'Merge now' } })
    // A late, OLDER copy of the done (a backfill): still the same fact.
    add(OK, 'neon.done.backfill', { occurred_at: '2026-12-04T08:04:00Z', kind: 'card.status', card_id: NEON, title: 'backfilled', meta: { from: 'review', to: 'done' } })

    const r = sync()
    expect(r.events_read).toBe(5) // the duplicate uid was never stored
    expect(r.journal_added).toBe(0)
    const journal = read(J_REL)
    expect(countMatching(journal, new RegExp(`#${NEON} .* done\\.`))).toBe(1)
    expect(countMatching(journal, /PR 988 merged/)).toBe(1)
    expect(countMatching(journal, /decision 41 on/)).toBe(1)
    expect(journalLinesFor(journal, done)).toHaveLength(1)
    // A full rebuild agrees: the first-stored event of each fact carries the line.
    expect(journal).toBe(fullRebuild().journal)
  })

  it('re-running the same window (cursor not moved, e.g. a crash after the write) adds nothing', () => {
    sync({ now: T1 })
    const cur = readSyncCursor(getDb(), OK, DEV)!
    seedNew()
    sync()
    const once = read(J_REL)
    getDb().prepare('UPDATE memory_sync_cursors SET through_event_id = ? WHERE workspace = ? AND bot = ?').run(cur.through_event_id, OK, DEV)
    const r = sync()
    expect(r.events_read).toBe(K_NEW)
    expect(r.journal_added).toBe(0)
    expect(read(J_REL)).toBe(once)
  })

  it('a card reopened and finished again is a NEW fact and gets its own line', () => {
    sync({ now: T1 })
    seedNew()
    sync()
    status('neon.reopen', NEON, '2026-12-04T10:30:00Z', 'done', 'working')
    status('neon.done2', NEON, '2026-12-04T11:30:00Z', 'working', 'done')
    const r = sync()
    expect(r.journal_added).toBe(1)
    expect(countMatching(read(J_REL), new RegExp(`#${NEON} .* done\\.`))).toBe(2)
    expect(read(J_REL)).toBe(fullRebuild().journal)
  })
})

describe('3. full rebuild: explicit recovery path, never the nightly default', () => {
  it('rebuild heals a reworded server line and resets the cursor; incremental leaves old lines alone', () => {
    sync({ now: T1 })
    seedNew()
    sync()
    const merged = journalLinesFor(read(J_REL), ID['neon.merged'])[0]
    const tampered = merged.replace('merged for', 'MERGED (edited by hand) for')
    write(KB, J_REL, read(J_REL).replace(merged, tampered))
    add(OK, 'noise.after', { occurred_at: '2026-12-04T11:00:00Z', kind: 'card.audit', card_id: NOISE, title: 'x' })

    // The nightly default (no mode) is incremental: it does not re-derive the old line.
    const nightly = runConsolidation({ kbRoot: KB, chatBots: BOTS, now: T2, skipIndex: true })
    expect(nightly.mode).toBe('incremental')
    expect(nightly.bots[0]).toMatchObject({ mode: 'incremental', events_read: 1 })
    expect(read(J_REL)).toContain(tampered)

    // The explicit rebuild heals it and puts the cursor at the end of the log.
    const rb = runConsolidation({ kbRoot: KB, chatBots: BOTS, now: T2, mode: 'rebuild', skipIndex: true })
    expect(rb.bots).toHaveLength(1)
    expect(rb.bots[0]).toMatchObject({ mode: 'rebuild', reason: 'requested', journal_updated: 1 })
    expect(read(J_REL)).toContain(merged)
    expect(read(J_REL)).not.toContain('edited by hand')
    expect(readSyncCursor(getDb(), OK, DEV)!.through_event_id).toBe(ID['noise.after'])
    expect(read(J_REL)).toBe(fullRebuild().journal)
  })

  it('a log shorter than the cursor (restored or purged file) falls back to a rebuild', () => {
    sync({ now: T1 })
    getDb().prepare('UPDATE memory_sync_cursors SET through_event_id = 999999 WHERE bot = ?').run(DEV)
    const r = sync()
    expect(r).toMatchObject({ mode: 'rebuild', reason: 'log_behind_cursor' })
    expect(readSyncCursor(getDb(), OK, DEV)!.through_event_id).toBeLessThan(999999)
  })

  it('a dry run reports and writes nothing, and leaves the cursor', () => {
    const r = sync({ dryRun: true })
    expect(r).toMatchObject({ dry_run: true, mode: 'rebuild', reason: 'first_run' })
    expect(fs.existsSync(abs(KB, J_REL))).toBe(false)
    expect(readSyncCursor(getDb(), OK, DEV)).toBeNull()
  })
})

describe('4. the old open-loops list is never read or written', () => {
  it('a hand-kept open-loops.md stays byte-for-byte, through a first run, an incremental run and a rebuild', () => {
    const OLD = '# Operation Kit Dev: open loops\n\n## Waiting on Operator\n\n1. **Neon** (#902150). In review.\n'
    write(KB, L_REL, OLD)
    const mtime = fs.statSync(abs(KB, L_REL)).mtimeMs
    sync({ now: T1 })
    seedNew()
    sync()
    runConsolidation({ kbRoot: KB, chatBots: BOTS, now: T2, mode: 'rebuild', skipIndex: true })
    expect(read(L_REL)).toBe(OLD)
    expect(fs.statSync(abs(KB, L_REL)).mtimeMs).toBe(mtime)
    expect(readSyncCursor(getDb(), OK, DEV)!.next_stale_at).toBeNull()
  })
})

describe('5. privacy: calls are pointers, restricted calls are not read', () => {
  const call = (over: Partial<NormalizedCall>): NormalizedCall => ({
    uid: `granola:fixture-${++seq}`,
    source: 'granola',
    title: 'Acme pricing: their budget is 2M',
    started_at: '2026-12-04T07:00:00Z',
    ended_at: '2026-12-04T07:30:00Z',
    meeting_type: 'client',
    company: 'Acme Corp',
    company_key: 'acme.example',
    attendees: [{ name: 'Dana Buyer', email: 'dana@acme.example', side: 'external' }],
    source_url: 'https://notes.example.com/d/1',
    consent_basis: 'recording disclosed in invite',
    segments: [{ seq: 0, speaker: 'Dana Buyer', side: 'external', start: '2026-12-04T07:01:00Z', end: '2026-12-04T07:01:10Z', text: 'Our walk-away price is 1.8M, keep that between us.' }],
    links: { card_ids: [LOCK] },
    ingested_by: 'test',
    ...over,
  })

  it('a client call on the bot card becomes one pointer line with no title, company, attendee or transcript', () => {
    sync({ now: T1 })
    const r1 = appendCall(OK, call({}))
    appendCall(OK, call({ uid: 'granola:secret-hr', visibility: 'restricted', title: 'Salary review', segments: [{ seq: 0, speaker: 'X', text: 'confidential salary numbers' }] }))
    const r = sync()
    expect(r.journal_added).toBe(1)
    const journal = read(J_REL)
    const line = journal.split('\n').find(l => l.includes(`call ${r1.call_id} linked`))!
    expect(line).toMatch(new RegExp(`^- 2026-12-04 07:00Z: client call ${r1.call_id} linked to #${LOCK} Fix the deploy lock\\. \\[src: card #${LOCK} · call ${r1.call_id} · ev \\d+ · 2026-12-04 07:00Z\\]$`))
    for (const secret of ['Acme', 'budget', '2M', 'Dana', 'acme.example', 'walk-away', '1.8M', 'Salary', 'salary']) {
      expect(journal).not.toContain(secret)
    }
    expect(journal).toBe(fullRebuild().journal)
  })
})

describe('6. off by default; one nightly run per day; the routine inventory only reads', () => {
  it('no switch row = not enabled and no nightly claim; a bot off the derived-notes list is never written', () => {
    expect(consolidateEnabled(getDb(), {})).toBe(false)
    expect(claimNightlyRun(getDb(), new Date('2026-12-04T05:00:00Z'))).toBeNull()
    expect(consolidateEnabled(getDb(), { CC_MEMORY_CONSOLIDATE_ENABLED: '1' })).toBe(true)
    setSetting(DERIVED_NOTES_SETTING, null)
    expect(sync()).toMatchObject({ mode: 'skipped', reason: 'off' })
    expect(runConsolidation({ kbRoot: KB, chatBots: BOTS, skipIndex: true }).bots).toEqual([])
    expect(fs.existsSync(abs(KB, J_REL))).toBe(false)
  })

  it('when switched on, it runs once per UTC day from the configured hour once completed', () => {
    setSetting(CONSOLIDATE_SETTING, '1')
    setSetting(CONSOLIDATE_HOUR_SETTING, '4')
    const db = getDb()
    expect(claimNightlyRun(db, new Date('2026-12-04T03:59:00Z'))).toBeNull()
    const id = claimNightlyRun(db, new Date('2026-12-04T04:10:00Z'))
    expect(id).toBeGreaterThan(0)
    finishRun(db, id!, { mode: 'incremental', dry_run: false, bots: [], index: [], ok: true })
    expect(claimNightlyRun(db, new Date('2026-12-04T05:10:00Z'))).toBeNull()
    expect(claimNightlyRun(db, new Date('2026-12-05T04:10:00Z'))).toBeGreaterThan(id!)
  })

  it('a crashed or failed nightly run leaves finished_at NULL and retries cleanly on the same day', () => {
    setSetting(CONSOLIDATE_SETTING, '1')
    setSetting(CONSOLIDATE_HOUR_SETTING, '4')
    const db = getDb()
    const row = (id: number) => db.prepare('SELECT started_at, finished_at, ok, summary FROM memory_sync_runs WHERE id = ?').get(id) as {
      started_at: string; finished_at: string | null; ok: number | null; summary: string | null
    }

    // 1. Simulated crash (run throws mid-pass before finishRun is ever called).
    expect(() => runNightlyTick(db, new Date('2026-12-04T04:10:00Z'), () => {
      throw new Error('simulated process crash')
    })).toThrow('simulated process crash')
    const crashed = db.prepare("SELECT id, finished_at, ok FROM memory_sync_runs WHERE trigger = 'nightly' AND day = '2026-12-04'").get() as {
      id: number; finished_at: string | null; ok: number | null
    }
    expect(crashed.finished_at).toBeNull()
    expect(crashed.ok).toBeNull()

    // 2. Next tick retries the unfinished row; if it returns ok: false, finished_at still stays NULL.
    const failed = runNightlyTick(db, new Date('2026-12-04T04:20:00Z'), () => ({
      mode: 'incremental', dry_run: false, index: [], ok: false,
      bots: [{
        bot: DEV, workspace: OK, mode: 'incremental', reason: 'error',
        events_read: 0, cards_touched: 0, journal_added: 0, journal_updated: 0,
        from_event_id: 0, through_event_id: 0, more: false, dry_run: false, error: 'disk busy',
      }],
    }))
    expect(failed.claimed).toBe(true)
    expect(failed.id).toBe(crashed.id)
    expect(row(crashed.id)).toMatchObject({ started_at: '2026-12-04T04:20:00.000Z', finished_at: null, ok: 0 })

    // 3. Subsequent retry succeeds: finished_at is now set, ok = 1, and later ticks that day are skipped.
    const ok = runNightlyTick(db, new Date('2026-12-04T04:30:00Z'), () => ({
      mode: 'incremental', dry_run: false, index: [], ok: true, bots: [],
    }))
    expect(ok.claimed).toBe(true)
    expect(ok.id).toBe(crashed.id)
    expect(row(crashed.id).finished_at).not.toBeNull()
    expect(row(crashed.id).ok).toBe(1)

    const again = runNightlyTick(db, new Date('2026-12-04T05:00:00Z'), () => {
      throw new Error('must not run again after a successful nightly pass')
    })
    expect(again).toEqual({ claimed: false, id: null, result: null })
  })

  it('the inventory lists likely re-summarizers and changes no routine', () => {
    const db = getDb()
    const ins = db.prepare('INSERT INTO routines (name, cron_expr, objective_template, enabled) VALUES (?, ?, ?, ?)')
    ins.run('knowledge-sync nightly', '0 4 * * *', 'Re-summarize every folder of the vault into its index note.', 1)
    ins.run('ops: weekly invoice check', '0 9 * * 1', 'Check unpaid invoices.', 1)
    ins.run('vault consolidation', '30 4 * * *', 'Consolidate yesterday into the notes.', 0)
    const before = db.prepare('SELECT * FROM routines ORDER BY id').all()
    const rows = inventoryResummarizingRoutines(db)
    expect(rows.map(r => [r.name, r.enabled])).toEqual([['knowledge-sync nightly', true], ['vault consolidation', false]])
    expect(rows[0].matched).toEqual(expect.arrayContaining(['knowledge-sync', 're-summarize']))
    expect(JSON.stringify(rows)).not.toContain('every folder') // never the template text
    expect(db.prepare('SELECT * FROM routines ORDER BY id').all()).toEqual(before)
    db.prepare('DELETE FROM routines').run()
  })
})
