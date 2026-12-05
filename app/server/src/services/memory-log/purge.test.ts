/**
 * Retention, privacy and purges of the event log (obj 902185, docs/design/EVENT-LOG-MEMORY.md §12).
 *
 * Proves, on real memory files:
 *   - a purge REALLY removes the bytes: after it, the raw file (and its WAL) no longer
 *     contain the words (secure_delete + FTS optimize + wal_checkpoint TRUNCATE), while the
 *     append-only triggers still refuse any delete without a grant;
 *   - dependents (links, header events, digests) go first, so no foreign key blocks it;
 *   - every purge leaves a `purges` row + `memory.purged` event + a ledger row with counts
 *     and a hash, never the content;
 *   - a memory file restored from an older backup gets every newer purge replayed before
 *     it is read, and only the newer ones;
 *   - forget a person / a company / my messages, retention, visibility moves, the
 *     visibility policy, card moves and workspace merges;
 *   - derived vault notes and anything else checked by the transcript guard never repeat a
 *     client / prospect call; logs never carry transcript text.
 *
 * Every person, company and word here is invented; domains use the reserved .example TLD.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-purge-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memory-purge-0123456789'

const { initDb, getDb } = await import('../../db/index.js')
const store = await import('./store.js')
const { appendCall, appendEvents, closeMemoryStore, memoryFilePath, openMemoryReader, withMemoryReader } = store
const { executePurge, previewPurge, ledgerCursorOf, readStoredCall, attendeeKey } = await import('./purge.js')
const privacy = await import('./privacy.js')
const retention = await import('./retention.js')
const { findCallQuotes, withholdCallQuotes } = await import('./transcript-guard.js')
const { searchMemory } = await import('./search.js')
const { memoryAccessForBot, memoryAccessForCard } = await import('./access.js')
const { rebuildBotNotes } = await import('./derived-notes.js')
const { findExistingCall } = await import('./calls/ingest.js')
import type { MemoryFileRef, NormalizedCall } from '../../../../shared/memory-log.js'

const ADMIN = 1
const MEMBER = 2
const OUTSIDER = 3

function setSetting(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

let wsSeq = 0
function newWorkspace(): string {
  const ws = `pv${++wsSeq}`
  getDb().prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  return ws
}

/** True when the raw bytes of the memory file (or its WAL) contain `needle`. */
function fileHas(ref: string | MemoryFileRef, needle: string): boolean {
  const f = memoryFilePath(ref)
  return ['', '-wal'].some(s => {
    try { return fs.readFileSync(f + s).includes(Buffer.from(needle, 'utf8')) } catch { return false }
  })
}

function count(ref: string | MemoryFileRef, sql: string, ...params: unknown[]): number {
  return withMemoryReader(ref, db => (db.prepare(sql).get(...params) as { n: number }).n, 0)
}

let callSeq = 0
function call(over: Partial<NormalizedCall> = {}): NormalizedCall {
  callSeq++
  return {
    uid: `upload:synthetic-${callSeq}`,
    source: 'upload',
    title: `Synthetic call ${callSeq}`,
    started_at: '2026-12-01T15:00:00Z',
    meeting_type: 'client',
    company: 'Bramblecore',
    company_key: 'bramblecore.example',
    attendees: [
      { name: 'Quincy Varga', email: 'quincy@bramblecore.example', side: 'external', speaker_labels: ['Speaker 2'] },
      { name: 'Sam Teamson', email: 'sam@ourco.example', side: 'internal' },
    ],
    ingested_by: 'test',
    segments: [
      { seq: 0, speaker: 'Sam Teamson', side: 'internal', start: '2026-12-01T15:00:05Z', text: 'Thanks for joining, let us start with the plan' },
      { seq: 1, speaker: 'Quincy Varga', side: 'external', start: '2026-12-01T15:01:00Z', text: 'Our zephyrquartz budget is tight this quarter and next year' },
      { seq: 2, speaker_label: 'Speaker 2', side: 'external', start: '2026-12-01T15:02:00Z', text: 'and the lumenwhistle contract renews in March' },
      { seq: 3, speaker: 'Sam Teamson', side: 'internal', start: '2026-12-01T15:03:00Z', text: 'Noted, Quincy Varga wants a smaller first phase' },
      { seq: 4, speaker: 'Sam Teamson', side: 'internal', start: '2026-12-01T15:04:00Z', text: 'We will send the proposal on Friday' },
    ],
    ...over,
  }
}

/** Filler, so the purged rows share pages with rows that stay. */
function filler(ws: string, n = 60): void {
  appendEvents(ws, Array.from({ length: n }, (_, i) => ({
    uid: `filler:${ws}:${i}:${Math.random()}`,
    occurred_at: '2026-12-01T09:00:00Z',
    kind: 'session.assistant' as const,
    actor_type: 'worker' as const,
    card_id: 900,
    title: 'step',
    body: `routine progress note number ${i} about the build pipeline and nothing private`,
  })))
}

beforeAll(() => {
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN, 'admin', 'admin')
  ins.run(MEMBER, 'member', 'member')
  ins.run(OUTSIDER, 'outsider', 'member')
})

afterAll(() => {
  closeMemoryStore()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('a purge really removes data (§12 "How a purge really removes data")', () => {
  it('removes the rows, the FTS entries and the bytes; the record holds counts and a hash only', () => {
    const ws = newWorkspace()
    filler(ws)
    const c = appendCall(ws, call())
    filler(ws, 20)
    expect(fileHas(ws, 'zephyrquartz')).toBe(true) // sanity: the word is in the file before
    const ref = { kind: 'workspace' as const, workspace: ws }

    const r = executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [`upload:synthetic-${callSeq}`] }], summary: 'test purge' })
    expect(r.counts).toMatchObject({ calls: 1, segments: 5 })
    expect(r.rows_removed).toBeGreaterThan(0)
    expect(r.content_sha256).toMatch(/^[0-9a-f]{64}$/)

    // the rows and the index entries are gone
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls WHERE id = ?', c.call_id)).toBe(0)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM call_segments WHERE call_id = ?', c.call_id)).toBe(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM call_segments_fts WHERE call_segments_fts MATCH 'zephyrquartz'`)).toBe(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM events WHERE call_id = ?`, c.call_id)).toBe(0)
    // ... and the bytes: not in the main file, not in the WAL
    for (const w of ['zephyrquartz', 'lumenwhistle', 'Quincy Varga', 'quincy@bramblecore.example']) expect(fileHas(ws, w), w).toBe(false)
    expect(fs.existsSync(memoryFilePath(ref) + '-wal') ? fs.statSync(memoryFilePath(ref) + '-wal').size : 0).toBe(0)

    // the record: purges row + memory.purged event + applied ledger row, none with content
    const rec = withMemoryReader(ws, db => db.prepare('SELECT * FROM purges').all(), []) as Array<Record<string, unknown>>
    expect(rec).toHaveLength(1)
    expect(rec[0]).toMatchObject({ reason: 'person_request', requested_by: 'user:1', ledger_id: r.ledger_id, content_sha256: r.content_sha256 })
    const ev = withMemoryReader(ws, db => db.prepare(`SELECT title, body, meta FROM events WHERE kind = 'memory.purged'`).get(), null) as Record<string, string>
    expect(JSON.stringify(ev)).not.toMatch(/zephyrquartz|Quincy|bramblecore/i)
    const ledger = getDb().prepare('SELECT * FROM memory_purge_ledger WHERE id = ?').get(r.ledger_id) as Record<string, unknown>
    expect(ledger).toMatchObject({ file: `workspace:${ws}`, reason: 'person_request', status: 'applied', rows_removed: r.rows_removed })
    expect(JSON.stringify(ledger)).not.toMatch(/zephyrquartz|Quincy|lumenwhistle/i)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM purge_grants')).toBe(0) // no grant outlives the purge
    expect(withMemoryReader(ws, db => ledgerCursorOf(db), 0)).toBe(r.ledger_id)
  })

  it('without a grant the database still refuses a delete (append-only holds)', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    const raw = new Database(memoryFilePath(ws))
    raw.pragma('recursive_triggers = ON')
    try {
      expect(() => raw.prepare('DELETE FROM call_segments WHERE seq = 1').run()).toThrow(/append-only/)
      expect(() => raw.prepare(`DELETE FROM events WHERE kind = 'call.recorded'`).run()).toThrow(/append-only/)
    } finally { raw.close() }
  })

  it('deletes dependents first (links, header and link events, citing digests): no foreign key blocks it', () => {
    const ws = newWorkspace()
    const c = appendCall(ws, call({ links: { card_ids: [501, 502] } }))
    const raw = new Database(memoryFilePath(ws))
    const seg = (raw.prepare('SELECT id FROM call_segments WHERE call_id = ? AND seq = 1').get(c.call_id) as { id: number }).id
    raw.prepare(`INSERT INTO digests (scope, scope_key, summary, cites, through_event_id, created_at) VALUES ('call', ?, 'digest of the call', '[]', 1, ?)`).run(String(c.call_id), new Date().toISOString())
    raw.prepare(`INSERT INTO digests (scope, scope_key, summary, cites, through_event_id, created_at) VALUES ('card', '501', 'quotes a turn', ?, 1, ?)`).run(JSON.stringify([{ segment_id: seg }]), new Date().toISOString())
    raw.prepare(`INSERT INTO digests (scope, scope_key, summary, cites, through_event_id, created_at) VALUES ('day', '2026-12-01', 'unrelated', '[]', 1, ?)`).run(new Date().toISOString())
    raw.close()
    expect(count(ws, 'SELECT COUNT(*) AS n FROM call_links WHERE call_id = ?', c.call_id)).toBe(2)
    const r = executePurge({ file: ws, reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [`upload:synthetic-${callSeq}`] }] })
    expect(r.counts).toMatchObject({ calls: 1, segments: 5, links: 2, digests: 2 })
    expect(count(ws, 'SELECT COUNT(*) AS n FROM call_links')).toBe(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM events WHERE kind IN ('call.recorded', 'call.linked')`)).toBe(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM digests`)).toBe(1) // the unrelated digest stays
  })

  it('a purge that names nothing removes nothing and still records an applied ledger row', () => {
    const ws = newWorkspace()
    filler(ws, 3)
    const r = executePurge({ file: ws, reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'delete', events: ['nope:1'] }] })
    expect(r.rows_removed).toBe(0)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM events')).toBe(3)
    expect(executePurge({ file: newWorkspace(), reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'everything' }] }).ledger_id).toBeNull() // no file = nothing to purge
  })
})

describe('restore from a backup replays the ledger (§12 "Backups")', () => {
  function snapshot(ws: string, dir: string): void {
    // what the backup does: a consistent copy of a file at rest
    closeMemoryStore()
    fs.mkdirSync(dir, { recursive: true })
    for (const s of ['', '-wal']) {
      const f = memoryFilePath(ws) + s
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, path.basename(f)))
    }
  }
  function restore(ws: string, dir: string): void {
    closeMemoryStore()
    const f = memoryFilePath(ws)
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + s) } catch { /* none */ } }
    for (const s of ['', '-wal']) {
      const b = path.join(dir, path.basename(f) + s)
      if (fs.existsSync(b)) fs.copyFileSync(b, f + s)
    }
  }

  it('a file restored from before a purge has that purge applied before the first read', () => {
    const ws = newWorkspace()
    filler(ws)
    appendCall(ws, call())
    const uid = `upload:synthetic-${callSeq}`
    const bak = path.join(TMP, `bak-${ws}`)
    snapshot(ws, bak)
    const r = executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [uid] }] })
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)

    restore(ws, bak)
    // the restored copy still has the words on disk ...
    expect(fileHas(ws, 'zephyrquartz')).toBe(true)
    // ... until the first open replays the ledger: a search never sees them
    const hits = searchMemory({ workspace: ws, cards: { kind: 'all' }, restricted: false }, { q: 'zephyrquartz' })
    expect(hits.hits).toEqual([])
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    expect(withMemoryReader(ws, db => ledgerCursorOf(db), 0)).toBe(r.ledger_id)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM purges')).toBe(1)
  })

  it('only purges NEWER than the backup are replayed (the cursor travels with the file)', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    const first = `upload:synthetic-${callSeq}`
    appendCall(ws, call())
    const second = `upload:synthetic-${callSeq}`
    executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [first] }] })
    const bak = path.join(TMP, `bak-${ws}`)
    snapshot(ws, bak) // taken AFTER the first purge
    const r2 = executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [second] }] })
    restore(ws, bak)
    const reader = openMemoryReader(ws)!
    try {
      expect((reader.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n).toBe(0)
      // purge 1 was in the backup already (one record), purge 2 was replayed (one more)
      expect((reader.prepare('SELECT ledger_id FROM purges ORDER BY id').all() as Array<{ ledger_id: number }>).map(x => x.ledger_id)).toHaveLength(2)
      expect(ledgerCursorOf(reader)).toBe(r2.ledger_id)
    } finally { reader.close() }
  })

  it('a failed purge is marked failed, removes nothing and is never replayed', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    expect(() => executePurge({ file: ws, reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'retention', scope: 'events', before: 'not a date' }] })).toThrow()
    const row = getDb().prepare(`SELECT status FROM memory_purge_ledger WHERE file = ? ORDER BY id DESC`).get(`workspace:${ws}`) as { status: string }
    expect(row.status).toBe('failed')
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls')).toBe(1)
  })
})

describe('forget a person / a company / my messages (§12 "People can be forgotten")', () => {
  it('forget a person removes their turns, the turns naming them, and their attendee entry; the call stays findable for the rest', () => {
    const ws = newWorkspace()
    filler(ws)
    appendCall(ws, call({ title: 'Kickoff with Quincy Varga' }))
    const uid = `upload:synthetic-${callSeq}`
    appendCall(ws, call({ company: 'Other Co', company_key: 'otherco.example', attendees: [{ name: 'Pat Elsewhere', email: 'pat@otherco.example', side: 'external' }], segments: [{ seq: 0, speaker: 'Pat Elsewhere', text: 'An unrelated call about the harbor schedule' }] }))

    const dry = privacy.forgetPerson(ws, { email: 'Quincy@Bramblecore.example' }, { dryRun: true, requestedBy: 'user:1' })
    expect(dry.dry_run).toBe(true)
    expect(dry.files[0].preview).toMatchObject({ segments: 3, attendees: 1 })
    expect(fileHas(ws, 'zephyrquartz')).toBe(true) // the dry run removed nothing

    const out = privacy.forgetPerson(ws, { email: 'quincy@bramblecore.example' }, { requestedBy: 'user:1' })
    expect(out.rows_removed).toBeGreaterThan(0)
    const stored = withMemoryReader(ws, db => {
      const id = (db.prepare('SELECT id FROM calls WHERE uid = ?').get(uid) as { id: number }).id
      return readStoredCall(db, id)
    }, null)!
    expect(stored.segments.map(s => s.seq)).toEqual([0, 4]) // their two turns + the one naming them are gone
    expect(stored.call.attendees!.map(a => a.email)).toEqual(['sam@ourco.example'])
    expect(stored.call.title).toBe('Call on 2026-12-01 (title removed on request)')
    for (const w of ['zephyrquartz', 'lumenwhistle', 'Quincy', 'quincy@bramblecore.example']) expect(fileHas(ws, w), w).toBe(false)
    // the unrelated call is untouched; the rewritten call keeps its uid, so a re-import is a duplicate
    expect(fileHas(ws, 'harbor schedule')).toBe(true)
    expect(findExistingCall(ws, uid)).not.toBeNull()
    // the ledger holds a hash for the attendee, never the address
    const ops = (getDb().prepare(`SELECT ops, summary FROM memory_purge_ledger WHERE file = ? ORDER BY id DESC`).get(`workspace:${ws}`) as { ops: string; summary: string })
    expect(ops.ops).toContain(attendeeKey({ name: 'Quincy Varga', email: 'quincy@bramblecore.example' }))
    expect(ops.ops + ops.summary).not.toMatch(/quincy|varga|bramblecore/i)
  })

  it('forget a person by name reaches the restricted file too', () => {
    const ws = newWorkspace()
    appendCall(ws, call({ visibility: 'restricted' }))
    const out = privacy.forgetPerson(ws, { name: 'quincy varga' }, { requestedBy: 'user:1' })
    expect(out.files.map(f => f.file)).toEqual([`restricted:${ws}`])
    expect(fileHas({ kind: 'restricted', workspace: ws }, 'zephyrquartz')).toBe(false)
  })

  it('forget a company removes its whole calls from both files and nothing else', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    appendCall(ws, call({ visibility: 'restricted' }))
    appendCall(ws, call({ company: null, company_key: null, attendees: [{ name: 'Rae', email: 'rae@bramblecore.example', side: 'external' }] }))
    appendCall(ws, call({ company: 'Kestrel Labs', company_key: 'kestrel.example', attendees: [], segments: [{ seq: 0, speaker: 'K', text: 'kestrel stays put' }] }))
    const out = privacy.forgetCompany(ws, 'bramblecore.example', { requestedBy: 'user:1' })
    expect(out.files.map(f => [f.file, f.preview.calls])).toEqual([[`workspace:${ws}`, 2], [`restricted:${ws}`, 1]])
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls')).toBe(1)
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    expect(fileHas({ kind: 'restricted', workspace: ws }, 'zephyrquartz')).toBe(false)
    expect(fileHas(ws, 'kestrel stays put')).toBe(true)
  })

  it('forget my messages removes only that person\'s chat rows (one bot, or all), never another person\'s', () => {
    const me = { kind: 'person' as const, userId: 41 }
    const other = { kind: 'person' as const, userId: 42 }
    const chat = (userId: number, bot: string, i: number, text: string) => ({
      uid: `chat:${userId}:${bot}:${i}`, occurred_at: '2026-12-02T10:00:00Z', kind: 'chat.user' as const, actor_type: 'person' as const,
      actor: String(userId), chat_lane: `${userId}:${bot}`, title: 'message', body: text,
    })
    appendEvents(me, [chat(41, 'dev', 1, 'my private velvetparrot note'), chat(41, 'sales', 2, 'sales lane mossgarden note')])
    appendEvents(other, [chat(42, 'dev', 1, 'someone else velvetparrot')])
    const out = privacy.forgetMyMessages(41, { bot: 'dev' })
    expect(out.rows_removed).toBe(1)
    expect(fileHas(me, 'velvetparrot')).toBe(false)
    expect(fileHas(me, 'mossgarden')).toBe(true)
    expect(fileHas(other, 'velvetparrot')).toBe(true)
    privacy.forgetMyMessages(41, {})
    expect(fileHas(me, 'mossgarden')).toBe(false)
  })

  it('refuses a request that names nobody', () => {
    expect(() => privacy.forgetPerson(newWorkspace(), {}, { requestedBy: 'user:1' })).toThrow(/name or email/)
    expect(() => privacy.forgetPerson(newWorkspace(), { name: 'Al' }, { requestedBy: 'user:1' })).toThrow(/3-200/)
    expect(() => privacy.forgetCompany(newWorkspace(), '', { requestedBy: 'user:1' })).toThrow(/company/)
  })
})

describe('retention (§12 "Retention")', () => {
  const dir = path.join(TMP, 'retention-memory')
  const keys = retention.RETENTION_KEYS.map(k => retention.retentionSettingKey(k))
  beforeAll(() => { closeMemoryStore(); process.env.CC_MEMORY_DIR = dir })
  afterAll(() => { closeMemoryStore(); process.env.CC_MEMORY_DIR = path.join(TMP, 'memory'); for (const k of keys) setSetting(k, null) })

  it('keeps everything by default, and removes only what a setting puts past its age', () => {
    const ws = newWorkspace()
    const now = new Date('2026-12-04T04:00:00Z')
    const old = '2024-01-10T10:00:00Z'
    appendCall(ws, call({ meeting_type: 'client', started_at: old, segments: [{ seq: 0, text: 'old client ivorylantern words' }] }))
    appendCall(ws, call({ meeting_type: 'prospect', started_at: old, segments: [{ seq: 0, text: 'old prospect copperwillow words' }] }))
    appendCall(ws, call({ meeting_type: 'prospect', started_at: '2026-12-01T10:00:00Z', segments: [{ seq: 0, text: 'new prospect saltmeadow words' }] }))
    appendCall(ws, call({ meeting_type: 'unknown', started_at: old, segments: [{ seq: 0, text: 'old unknown pinecipher words' }] }))
    appendEvents(ws, [
      { uid: 'r:1', occurred_at: old, kind: 'session.assistant', actor_type: 'worker', title: 'old', body: 'old session oakriddle text' },
      { uid: 'r:2', occurred_at: old, kind: 'session.tool_result', actor_type: 'worker', title: 'tool', body: 'old tool output hazelcrank' },
    ])

    const none = retention.runMemoryRetention({ now })
    expect(none).toMatchObject({ configured: false, rows_removed: 0 })
    expect(retention.retentionTick(now)).toBeNull() // nothing configured: the nightly pass is a no-op

    setSetting('memory_retention_days:call_prospect', '365')
    setSetting('memory_retention_days:tool_results', '90')
    const dry = retention.runMemoryRetention({ now, dryRun: true })
    expect(dry.files.find(f => f.file === `workspace:${ws}`)?.preview).toMatchObject({ calls: 2, events: 1 })
    expect(fileHas(ws, 'copperwillow')).toBe(true)

    const run = retention.retentionTick(now)!
    expect(run.rows_removed).toBeGreaterThan(0)
    expect(retention.retentionTick(now)).toBeNull() // once per day
    for (const gone of ['copperwillow', 'pinecipher', 'hazelcrank']) expect(fileHas(ws, gone), gone).toBe(false) // unknown follows the shorter of client/prospect
    for (const kept of ['ivorylantern', 'saltmeadow', 'oakriddle']) expect(fileHas(ws, kept), kept).toBe(true)
    const rec = withMemoryReader(ws, db => db.prepare(`SELECT reason, requested_by FROM purges`).all(), [])
    expect(rec).toEqual([{ reason: 'retention', requested_by: 'retention' }])
    expect(count(ws, `SELECT COUNT(*) AS n FROM events WHERE kind = 'memory.purged'`)).toBe(1)
  })

  it('maps settings to operations, and ignores bad values', () => {
    expect(retention.parseRetentionDays('30')).toBe(30)
    for (const bad of ['0', '-1', '1.5', 'abc', '99999999']) expect(retention.parseRetentionDays(bad)).toBeNull()
    const now = new Date('2026-12-04T00:00:00Z')
    const ops = retention.retentionOps('workspace', { events: null, tool_results: null, call_internal: 10, call_client: 400, call_prospect: 400 }, now)
    expect(ops).toEqual([
      { op: 'retention', scope: 'calls', before: '2026-11-24T00:00:00.000Z', meeting_types: ['internal'] },
      { op: 'retention', scope: 'calls', before: '2025-10-30T00:00:00.000Z', meeting_types: ['client', 'prospect', 'unknown'] },
    ])
    expect(retention.retentionOps('person', { events: 5, tool_results: null, call_internal: 10, call_client: null, call_prospect: null }, now)).toEqual([
      { op: 'retention', scope: 'events', before: '2026-11-29T00:00:00.000Z' },
    ])
  })
})

describe('visibility moves (§12 "Visibility")', () => {
  it('moving a call to restricted takes every byte of it out of the workspace file', () => {
    const ws = newWorkspace()
    filler(ws)
    const c = appendCall(ws, call({ links: { card_ids: [701] } }))
    const workspaceScope = { workspace: ws, cards: { kind: 'all' as const }, restricted: false }
    expect(searchMemory(workspaceScope, { q: 'zephyrquartz' }).hits).toHaveLength(1)

    const moved = privacy.changeCallVisibility(ws, String(c.call_id), 'restricted', { requestedBy: 'user:1' })
    expect(moved.to).toMatch(/^call r\d+$/)
    expect(searchMemory(workspaceScope, { q: 'zephyrquartz' }).hits).toEqual([])
    expect(searchMemory(workspaceScope, { q: 'zephyrquartz', syntax: 'fts' }).hits).toEqual([])
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    const both = searchMemory({ ...workspaceScope, restricted: true }, { q: 'zephyrquartz' })
    expect(both.hits.map(h => h.file)).toEqual(['restricted'])
    expect(getDb().prepare(`SELECT reason FROM memory_purge_ledger WHERE id = ?`).get(moved.ledger_id)).toEqual({ reason: 'visibility_change' })

    // and back: the restricted file loses it, links survive the round trip
    const back = privacy.changeCallVisibility(ws, moved.to.replace('call ', ''), 'workspace', { requestedBy: 'user:1' })
    expect(fileHas({ kind: 'restricted', workspace: ws }, 'zephyrquartz')).toBe(false)
    expect(count(ws, `SELECT COUNT(*) AS n FROM call_links WHERE card_id = 701`)).toBe(1)
    expect(back.to).toMatch(/^call \d+$/)
  })

  it('the visibility policy moves stored calls of a type the workspace now marks restricted (tightens only)', () => {
    const ws = newWorkspace()
    appendCall(ws, call({ meeting_type: 'client' }))
    appendCall(ws, call({ meeting_type: 'internal', segments: [{ seq: 0, text: 'internal standup birchmaple' }] }))
    setSetting(`memory_call_visibility:${ws}:client`, 'restricted')
    try {
      expect(privacy.applyCallVisibilityPolicy(ws, { dryRun: true, requestedBy: 'user:1' })).toMatchObject({ would_move: 1, moved: [] })
      const r = privacy.applyCallVisibilityPolicy(ws, { requestedBy: 'user:1' })
      expect(r.moved).toHaveLength(1)
      expect(fileHas(ws, 'zephyrquartz')).toBe(false)
      expect(fileHas(ws, 'birchmaple')).toBe(true)
      expect(fileHas({ kind: 'restricted', workspace: ws }, 'zephyrquartz')).toBe(true)
    } finally { setSetting(`memory_call_visibility:${ws}:client`, null) }
  })
})

describe('card moves and workspace merges (§12 "Card moves and workspace merges")', () => {
  it('a card move is a card.moved event in BOTH files; history stays where it was written', () => {
    const from = newWorkspace()
    const to = newWorkspace()
    appendEvents(from, [{ uid: 'cm:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 801, title: 'old history' }])
    expect(privacy.recordCardMove(getDb(), { cardId: 801, from, to, by: 'user:1' })).toBe(false) // log off = nothing written
    setSetting('memory_log_enabled', '1')
    try {
      expect(privacy.recordCardMove(getDb(), { cardId: 801, from, to, by: 'user:1', at: '2026-12-03T10:00:00Z' })).toBe(true)
    } finally { setSetting('memory_log_enabled', null) }
    for (const ws of [from, to]) {
      const ev = withMemoryReader(ws, db => db.prepare(`SELECT card_id, meta FROM events WHERE kind = 'card.moved'`).get(), null) as { card_id: number; meta: string }
      expect(ev.card_id).toBe(801)
      expect(JSON.parse(ev.meta)).toEqual({ from, to })
    }
    expect(count(from, `SELECT COUNT(*) AS n FROM events WHERE card_id = 801 AND kind = 'card.status'`)).toBe(1)
    expect(count(to, `SELECT COUNT(*) AS n FROM events WHERE card_id = 801 AND kind = 'card.status'`)).toBe(0)
    expect(privacy.cardMoveWorkspaces(to, 801)).toEqual([from])
  })

  it('a workspace merge copies the rows with new uids and meta.from, then purges the old files', () => {
    const from = newWorkspace()
    const to = newWorkspace()
    const [orig] = appendEvents(from, [{ uid: 'mg:1', occurred_at: '2026-12-01T10:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 901, title: 'first', body: 'merge oldtext riverstone' }])
    appendEvents(from, [{ uid: 'mg:2', occurred_at: '2026-12-01T11:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 901, title: 'correction', supersedes: orig.id }])
    appendCall(from, call())
    appendCall(from, call({ visibility: 'restricted', segments: [{ seq: 0, text: 'restricted cobblequill words' }] }))
    filler(from, 10)

    const dry = privacy.mergeWorkspaceMemory(from, to, { requestedBy: 'user:1' })
    expect(dry.files.map(f => [f.file, f.events, f.calls])).toEqual([[`workspace:${from}`, 12, 1], [`restricted:${from}`, 0, 1]])
    expect(fileHas(from, 'riverstone')).toBe(true)

    const r = privacy.mergeWorkspaceMemory(from, to, { apply: true, requestedBy: 'workspace-merge:user:1' })
    expect(r.files[0]).toMatchObject({ copied_events: 12, copied_calls: 1 })
    const copied = withMemoryReader(to, db => db.prepare(`SELECT id, uid, meta, supersedes FROM events WHERE uid LIKE 'merge:%' AND card_id = 901 ORDER BY id`).all(), []) as Array<{ id: number; uid: string; meta: string; supersedes: number | null }>
    expect(copied.map(c => c.uid)).toEqual([`merge:${from}:mg:1`, `merge:${from}:mg:2`])
    expect(JSON.parse(copied[0].meta)).toMatchObject({ from, from_uid: 'mg:1' })
    expect(copied[1].supersedes).toBe(copied[0].id)
    expect(fileHas(to, 'zephyrquartz')).toBe(true)
    expect(fileHas({ kind: 'restricted', workspace: to }, 'cobblequill')).toBe(true)
    expect(fileHas(to, 'cobblequill')).toBe(false) // the restricted call stays in a restricted file
    for (const w of ['riverstone', 'zephyrquartz']) expect(fileHas(from, w), w).toBe(false)
    expect(fileHas({ kind: 'restricted', workspace: from }, 'cobblequill')).toBe(false)
    expect(getDb().prepare(`SELECT reason FROM memory_purge_ledger WHERE file = ? ORDER BY id DESC`).get(`workspace:${from}`)).toEqual({ reason: 'workspace_removed' })
  })
})

describe('no transcript leaves the log (§12, "Do not export client or prospect transcripts")', () => {
  it('the transcript guard finds a line that repeats a client / prospect / restricted call, not an internal one or a short phrase', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    appendCall(ws, call({ meeting_type: 'prospect', visibility: 'restricted', segments: [{ seq: 0, text: 'the harrowgate acquisition closes after the audit in late spring' }] }))
    appendCall(ws, call({ meeting_type: 'internal', segments: [{ seq: 0, text: 'our own retro said the deploy checklist needs one more review step' }] }))
    const text = [
      '- Loop: follow up with Bramblecore', // no quote
      '- They said: Our zephyrquartz budget is tight this quarter and next year, per the call', // client quote
      '- harrowgate acquisition closes after the audit in late spring', // restricted prospect quote
      '- retro: the deploy checklist needs one more review step', // internal: allowed
      '- zephyrquartz budget', // too short to be a quote
    ].join('\n')
    expect(findCallQuotes(ws, text).map(q => q.line)).toEqual([1, 2])
    const w = withholdCallQuotes(ws, text)
    expect(w.withheld).toBe(2)
    expect(w.text).not.toMatch(/tight this quarter|harrowgate acquisition closes/)
    expect(w.text).toContain('needs one more review step')
  })

  it('a derived vault note built for a bot never repeats a client call, even when a card event quoted it', () => {
    const ws = newWorkspace()
    appendCall(ws, call({ links: { card_ids: [951] } }))
    // A worker copied a client's words into a decision title (the leak path into a derived journal line).
    const quoted = 'Client said our zephyrquartz budget is tight this quarter and next year so cut scope?'
    appendEvents(ws, [
      { uid: 'dn:1', occurred_at: '2026-12-02T10:00:00Z', kind: 'card.created', actor_type: 'system', card_id: 951, title: 'Card created', meta: { to: 'working', title: 'Bramblecore renewal' } },
      { uid: 'dn:2', occurred_at: '2026-12-02T11:00:00Z', kind: 'decision.raised', actor_type: 'worker', card_id: 951, decision_id: 77, title: quoted },
      { uid: 'dn:3', occurred_at: '2026-12-02T12:00:00Z', kind: 'decision.decided', actor_type: 'person', card_id: 951, decision_id: 77, title: quoted, meta: { chosen_label: 'Cut scope' } },
    ])
    const kb = path.join(TMP, `kb-${ws}`)
    const dirAbs = path.join(kb, 'workspaces', ws, 'bots', 'dev')
    fs.mkdirSync(dirAbs, { recursive: true })
    const r = rebuildBotNotes({
      slug: 'dev', workspace: ws, botName: 'Dev', cardIds: [951], titles: { 951: 'Bramblecore renewal' },
      dir: { abs: dirAbs, rel: `workspaces/${ws}/bots/dev`, workspace: ws }, kbRoot: kb, db: getDb(), dryRun: true,
      now: new Date('2026-12-04T00:00:00Z'), safeToWrite: () => true, writeAtomic: () => { throw new Error('dry run writes nothing') },
    })
    if (!r.ok) throw new Error(`rebuild refused: ${r.reason}`)
    expect(r.withheld).toBeGreaterThan(0)
    expect(r.journal.text).not.toMatch(/tight this quarter/)
    expect(r.journal.text).toContain('line withheld')
  })

  it('purge logging never carries transcript text', () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    try {
      const ws = newWorkspace()
      appendCall(ws, call())
      privacy.forgetPerson(ws, { name: 'Quincy Varga' }, { requestedBy: 'user:1' })
      privacy.forgetCompany(ws, 'bramblecore.example', { requestedBy: 'user:1' })
      try { executePurge({ file: ws, reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'retention', scope: 'calls', before: 'x', meeting_types: ['client'] }] }) } catch { /* expected */ }
      const logged = spies.flatMap(s => s.mock.calls.flat()).map(String).join('\n')
      expect(logged).not.toMatch(/zephyrquartz|lumenwhistle|Quincy|bramblecore/i)
    } finally { for (const s of spies) s.mockRestore() }
  })
})

describe('who may read restricted calls (§12 "Workspace wall", "Visibility")', () => {
  it('a bot reads a workspace only when it may use it AND its person is a member; restricted calls only when listed', () => {
    const ws = newWorkspace()
    getDb().prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, ws)
    const allowed = (slug: string, w: string) => slug !== 'blocked-bot' && w === ws
    expect(memoryAccessForBot({ slug: 'blocked-bot', userId: MEMBER, workspace: ws }, { botAllowed: allowed })).toMatchObject({ ok: false, code: 'bot_workspace_forbidden' })
    expect(memoryAccessForBot({ slug: 'dev', userId: OUTSIDER, workspace: ws }, { botAllowed: allowed })).toMatchObject({ ok: false, code: 'workspace_forbidden' })
    const plain = memoryAccessForBot({ slug: 'dev', userId: MEMBER, workspace: ws }, { botAllowed: allowed })
    expect(plain.ok && plain.access.scope.restricted).toBe(false)
    setSetting(`memory_restricted_call_bots:${ws}`, 'legal-bot, dev')
    try {
      const listed = memoryAccessForBot({ slug: 'dev', userId: MEMBER, workspace: ws }, { botAllowed: allowed })
      expect(listed.ok && listed.access.scope.restricted).toBe(true)
      expect(listed.ok && listed.access.caller).toBe(`bot:dev:${MEMBER}`)
      // a card worker never gets restricted calls, whatever the setting says
      const worker = memoryAccessForCard({ id: 5, workspace: ws })
      expect(worker.ok && worker.access.scope.restricted).toBe(false)
    } finally { setSetting(`memory_restricted_call_bots:${ws}`, null) }
  })

  it('previewPurge counts without removing', () => {
    const ws = newWorkspace()
    appendCall(ws, call())
    expect(previewPurge(ws, [{ op: 'everything' }])).toMatchObject({ calls: 1, segments: 5 })
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls')).toBe(1)
  })
})

describe('the ledger names nothing in clear; the journal and tombstones (§12 "Backups", "People can be forgotten")', () => {
  const quote = 'Our zephyrquartz budget is tight this quarter and next year'

  it('ledger ops and the journal hold keyed hashes of uids, never a uid that carries a name', async () => {
    const { uidKey, purgeStateDir, PURGE_JOURNAL_FILE } = await import('./purge.js')
    const ws = newWorkspace()
    const uid = 'granola:quincy-varga-kickoff-call'
    appendCall(ws, call({ uid }))
    const r = executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [uid] }] })
    expect(r.rows_removed).toBeGreaterThan(0)
    expect(r.cleanup).toBe('done')
    const row = getDb().prepare('SELECT ops, jid FROM memory_purge_ledger WHERE id = ?').get(r.ledger_id) as { ops: string; jid: string }
    expect(row.ops).toContain(uidKey(uid))
    expect(row.ops).not.toMatch(/quincy|varga|granola/i)
    const journal = fs.readFileSync(path.join(purgeStateDir(), PURGE_JOURNAL_FILE), 'utf8')
    const entry = journal.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(e => e.jid === row.jid)
    expect(entry).toBeTruthy()
    expect(JSON.stringify(entry)).not.toMatch(/quincy|varga|zephyrquartz/i)
    // the key file is private to the server user
    expect(fs.statSync(path.join(purgeStateDir(), 'memory-purge.key')).mode & 0o077).toBe(0)
  })

  it('a restore of an OLDER main database and memory file still replays the purge, from the journal', async () => {
    const { resetPurgeJournalSync } = await import('./purge.js')
    const ws = newWorkspace()
    filler(ws)
    appendCall(ws, call())
    const uid = `upload:synthetic-${callSeq}`
    const bak = path.join(TMP, `bak-main-${ws}`)
    closeMemoryStore()
    fs.mkdirSync(bak, { recursive: true })
    const f = memoryFilePath(ws)
    for (const s of ['', '-wal']) if (fs.existsSync(f + s)) fs.copyFileSync(f + s, path.join(bak, path.basename(f) + s))

    const r = executePurge({ file: ws, reason: 'person_request', requestedBy: 'user:1', ops: [{ op: 'delete', calls: [uid] }] })
    const jid = (getDb().prepare('SELECT jid FROM memory_purge_ledger WHERE id = ?').get(r.ledger_id) as { jid: string }).jid

    // Both come back from before the purge: the main database has no ledger row for it ...
    getDb().prepare('DELETE FROM memory_purge_ledger WHERE id = ?').run(r.ledger_id)
    closeMemoryStore()
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + s) } catch { /* none */ } }
    for (const s of ['', '-wal']) { const b = path.join(bak, path.basename(f) + s); if (fs.existsSync(b)) fs.copyFileSync(b, f + s) }
    resetPurgeJournalSync()
    expect(fileHas(ws, 'zephyrquartz')).toBe(true)

    // ... and the first read still never sees the words: the journal row is put back and replayed.
    expect(searchMemory({ workspace: ws, cards: { kind: 'all' }, restricted: false }, { q: 'zephyrquartz' }).hits).toEqual([])
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    expect(getDb().prepare('SELECT status FROM memory_purge_ledger WHERE jid = ?').get(jid)).toEqual({ status: 'applied' })
  })

  it('a call forgotten on request is never written back by a re-import (tombstone); retention does not tombstone', () => {
    const ws = newWorkspace()
    const c = call()
    appendCall(ws, c)
    privacy.forgetCompany(ws, 'bramblecore.example', { requestedBy: 'user:1' })
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls')).toBe(0)
    const again = appendCall(ws, c)
    expect(again.inserted).toBe(false)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM calls')).toBe(0)
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    // the tombstone is a keyed hash, not the uid
    expect(count(ws, 'SELECT COUNT(*) AS n FROM purged_uids WHERE uid_key = ?', c.uid)).toBe(0)
    expect(count(ws, 'SELECT COUNT(*) AS n FROM purged_uids')).toBeGreaterThan(0)

    // a forgotten chat row is not re-ingested either
    appendEvents(ws, [{ uid: 'chat:forgot-1', occurred_at: '2026-12-01T10:00:00Z', kind: 'session.followup', actor_type: 'person', card_id: 77, title: 't', body: 'emberlark note' }])
    executePurge({ file: ws, reason: 'legal', requestedBy: 'user:1', ops: [{ op: 'delete', events: ['chat:forgot-1'] }] })
    expect(appendEvents(ws, [{ uid: 'chat:forgot-1', occurred_at: '2026-12-01T10:00:00Z', kind: 'session.followup', actor_type: 'person', card_id: 77, title: 't', body: 'emberlark note' }])[0].inserted).toBe(false)
    expect(fileHas(ws, 'emberlark')).toBe(false)

    // retention: the age rule removes it, and a later write of the same uid is allowed (no tombstone)
    const ws2 = newWorkspace()
    const old = call({ started_at: '2020-01-01T10:00:00Z' })
    appendCall(ws2, old)
    executePurge({ file: ws2, reason: 'retention', requestedBy: 'system:retention', ops: [{ op: 'retention', scope: 'calls', before: '2021-01-01T00:00:00Z', meeting_types: ['client'] }] })
    expect(count(ws2, 'SELECT COUNT(*) AS n FROM calls')).toBe(0)
    expect(count(ws2, 'SELECT COUNT(*) AS n FROM purged_uids')).toBe(0)
  })

  it('copies of a call\'s words elsewhere in the file (a worker\'s memory_read result) go with it', () => {
    const ws = newWorkspace()
    filler(ws)
    appendCall(ws, call())
    appendEvents(ws, [
      { uid: 'tool:copy-1', occurred_at: '2026-12-01T16:00:00Z', kind: 'session.tool_result', actor_type: 'worker', card_id: 900, title: 'memory_read', body: `Quincy said: "${quote}" on the call` },
      { uid: 'tool:keep-1', occurred_at: '2026-12-01T16:00:00Z', kind: 'session.tool_result', actor_type: 'worker', card_id: 900, title: 'build', body: 'the pipeline built in four minutes' },
    ])
    privacy.forgetCompany(ws, 'bramblecore.example', { requestedBy: 'user:1' })
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
    expect(fileHas(ws, 'four minutes')).toBe(true)

    // and a move to restricted takes the copy out of the workspace file too
    const ws2 = newWorkspace()
    const c = appendCall(ws2, call())
    appendEvents(ws2, [{ uid: 'tool:copy-2', occurred_at: '2026-12-01T16:00:00Z', kind: 'session.tool_result', actor_type: 'worker', card_id: 900, title: 'memory_read', body: quote }])
    privacy.changeCallVisibility(ws2, String(c.call_id), 'restricted', { requestedBy: 'user:1' })
    expect(fileHas(ws2, 'zephyrquartz')).toBe(false)
    expect(searchMemory({ workspace: ws2, cards: { kind: 'all' }, restricted: false }, { q: 'zephyrquartz', syntax: 'fts' }).hits).toEqual([])
  })
})

describe('the derived index (card 902186) loses what a purge removes', () => {
  it('entity pointers and digests about a forgotten company are gone with its calls, bytes included', async () => {
    const { rebuildIndex } = await import('./index-layer.js')
    const ws = newWorkspace()
    filler(ws)
    appendCall(ws, call({ title: 'Budget review with Bramblecore', segments: [
      { seq: 0, speaker: 'Quincy Varga', side: 'external', start: '2026-12-01T15:01:00Z', text: 'We decided the zephyrquartz budget is tight, and we agreed to a smaller first phase' },
      { seq: 1, speaker: 'Sam Teamson', side: 'internal', start: '2026-12-01T15:02:00Z', text: 'Next step: we will send the proposal on Friday' },
    ] }))
    rebuildIndex(ws)
    expect(count(ws, `SELECT COUNT(*) AS n FROM entity_refs WHERE entity_kind = 'company'`)).toBeGreaterThan(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM digests WHERE scope = 'call'`)).toBe(1)

    privacy.forgetCompany(ws, 'bramblecore.example', { requestedBy: 'user:1' })
    expect(count(ws, `SELECT COUNT(*) AS n FROM entity_refs WHERE entity_key LIKE '%bramblecore%' OR label LIKE '%Quincy%' OR label LIKE '%Bramblecore%'`)).toBe(0)
    expect(count(ws, `SELECT COUNT(*) AS n FROM digests WHERE summary LIKE '%zephyrquartz%' OR summary LIKE '%Quincy%'`)).toBe(0)
    for (const w of ['zephyrquartz', 'Quincy Varga', 'bramblecore']) expect(fileHas(ws, w), w).toBe(false)
    // a rebuild from the purged log brings nothing back
    rebuildIndex(ws)
    expect(fileHas(ws, 'zephyrquartz')).toBe(false)
  })
})
