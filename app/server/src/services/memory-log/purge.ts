/**
 * Recorded purges of the event-log memory files (obj 902185,
 * docs/design/EVENT-LOG-MEMORY.md §12 "How a purge really removes data" + "Backups").
 *
 * The log is append-only (schema.ts triggers): a row can only be deleted while
 * `purge_grants` holds a grant for it. This module is the ONLY code that writes
 * those grants and deletes log rows. One purge:
 *
 *   1. writes a `memory_purge_ledger` row in the MAIN database (status pending): the
 *      operations by row uid / retention cut-off / attendee hash, never the content;
 *   2. in ONE transaction on the file's writer handle (`secure_delete` is on for every
 *      memory handle, schema.ts): inserts the grants, deletes the dependents first
 *      (`entity_refs` when that table exists, digests that cite the rows, `call_links`,
 *      `call_segments`), then the `events` / `calls` rows (the FTS entries go with them,
 *      by trigger), re-appends a cleaned copy for a call that only loses some turns,
 *      writes the `purges` row (counts + a hash of what was removed) and a
 *      `memory.purged` event (no content), moves the file's ledger cursor, and empties
 *      `purge_grants` — no grant outlives the transaction;
 *   3. outside the transaction: FTS `optimize` on both indexes and
 *      `wal_checkpoint(TRUNCATE)` (`optimizeMemoryFts`), so the removed words are in
 *      no page of the file and no WAL frame;
 *   4. marks the ledger row applied (or failed, and nothing was removed).
 *
 * Restore: every memory file keeps the id of the last ledger row applied to it
 * (`ingest_cursors` source `purge_ledger`). A file put back from an older backup has
 * an older cursor, so the first open in a process (store.ts open hook, registered
 * below) replays every ledger row newer than the backup before anyone reads it.
 *
 * A call that loses some turns (forget a person) is rewritten: the whole call is
 * purged and a copy without those turns (and without that attendee) is appended in
 * the same transaction, keeping its uid. Its row id changes; cites to the old id read
 * as `missing`, which is what a forgotten turn should look like.
 */
import type Database from 'better-sqlite3'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getDb } from '../../db/index.js'
import {
  MEETING_TYPES,
  TOOL_RESULT_KINDS,
  type MeetingType,
  type MemoryFileRef,
  type NormalizedCall,
  type NormalizedCallSegment,
} from '../../../../shared/memory-log.js'
import {
  appendCall,
  appendEvents,
  memoryDir,
  memoryFilePath,
  memoryWriterForPurge,
  registerMemoryFileOpenHook,
  registerMemoryUidKey,
  toMemoryFileRef,
} from './store.js'
import { optimizeMemoryFts } from './schema.js'

// ── Types ───────────────────────────────────────────────────────────────────

export const PURGE_REASONS = ['retention', 'person_request', 'secret_leak', 'workspace_removed', 'legal', 'visibility_change'] as const
export type PurgeReason = typeof PURGE_REASONS[number]

/** Kinds the retention pass never removes: the purge record itself. Calls follow their own setting. */
const NEVER_RETAINED_AWAY = ['memory.purged', 'call.recorded', 'call.linked'] as const

/**
 * One operation of a purge. Everything a ledger row holds: uids, a cut-off, hashes.
 *   delete        these events and whole calls (a call takes its segments, links and events)
 *   rewrite_call  keep the call but drop these turns (by seq) and these attendees (`attendeeKey`);
 *                 `clear_title` replaces a title that named the person
 * A live request names rows by uid (`events`, `calls`, `call`); the ledger stores the same ops
 * with every uid replaced by `uidKey(uid)` (`events_h`, `calls_h`, `call_h`), so a uid that
 * carries a name never sits in clear in the main database.
 *   retention     everything of `scope` older than `before` (calls: of these meeting types)
 *   everything    every row of the file except earlier purge records (workspace_removed)
 */
export type PurgeOp =
  | { op: 'delete'; events?: string[]; calls?: string[]; events_h?: string[]; calls_h?: string[] }
  | { op: 'rewrite_call'; call?: string; call_h?: string; drop_seqs: number[]; drop_attendees: string[]; clear_title?: boolean }
  | { op: 'retention'; scope: 'events' | 'tool_results'; before: string }
  | { op: 'retention'; scope: 'calls'; before: string; meeting_types: MeetingType[] }
  | { op: 'everything' }

export interface PurgeCounts {
  events: number
  calls: number
  segments: number
  links: number
  digests: number
  attendees: number
}

export interface PurgeRequest {
  file: string | MemoryFileRef
  reason: PurgeReason
  /** "user:3", "retention", "workspace-merge:user:1" … */
  requestedBy: string
  approvedBy?: string | null
  ops: PurgeOp[]
  /** One line for the ledger and the purge record. No content (counts, a person-free label). */
  summary?: string
}

export interface PurgeResult {
  file: MemoryFileRef
  ledger_id: number | null
  rows_removed: number
  counts: PurgeCounts
  content_sha256: string | null
  /** `pending`: the rows are gone but FTS optimize / WAL truncate did not finish; the next open redoes it. */
  cleanup: 'done' | 'pending'
}

const zero = (): PurgeCounts => ({ events: 0, calls: 0, segments: 0, links: 0, digests: 0, attendees: 0 })

export function memoryFileKey(ref: MemoryFileRef): string {
  return ref.kind === 'person' ? `person:${ref.userId}` : `${ref.kind}:${ref.workspace}`
}

// ── The install's purge key and journal (next to the database) ──────────────

/** Folder holding `memory-purge.key` and `memory-purge-ledger.jsonl`: the parent of memory/. */
export function purgeStateDir(): string {
  return path.dirname(memoryDir())
}
export const PURGE_KEY_FILE = 'memory-purge.key'
export const PURGE_JOURNAL_FILE = 'memory-purge-ledger.jsonl'

let keyCache: { file: string; key: Buffer } | null = null

/**
 * A random per-install key (0600 file, created on first use). Uids and attendees in the
 * ledger, the journal and the tombstones are HMACs with it: they can be matched again by
 * this install, and a guessed email address cannot be confirmed from the ledger alone.
 * install/backup.sh keeps the CURRENT key (and journal) on a restore.
 */
export function purgeKey(): Buffer {
  const file = path.join(purgeStateDir(), PURGE_KEY_FILE)
  if (keyCache?.file === file) return keyCache.key
  let hex = ''
  try { hex = fs.readFileSync(file, 'utf8').trim() } catch { /* first use */ }
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    hex = fs.readFileSync(file, 'utf8').trim()
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`memory-log: ${file} is not a purge key`)
  }
  keyCache = { file, key: Buffer.from(hex, 'hex') }
  return keyCache.key
}

const hmac = (label: string, v: string) => crypto.createHmac('sha256', purgeKey()).update(`${label}\0${v}`, 'utf8').digest('hex')

/** The keyed hash of a row uid (ledger ops, journal, tombstones). */
export function uidKey(uid: string): string {
  return hmac('uid', uid)
}

/** The identity of one attendee, hashed into a ledger op (never stored in clear). */
export function attendeeKey(a: { name?: string | null; email?: string | null }): string {
  return hmac('attendee', `${(a.email ?? '').trim().toLowerCase()}|${(a.name ?? '').trim().toLowerCase()}`)
}

/** The ops as the ledger stores them: every uid replaced by its keyed hash. */
export function ledgerOps(ops: PurgeOp[]): PurgeOp[] {
  return ops.map(op => {
    if (op.op === 'delete') {
      return {
        op: 'delete',
        events_h: [...(op.events_h ?? []), ...(op.events ?? []).map(uidKey)],
        calls_h: [...(op.calls_h ?? []), ...(op.calls ?? []).map(uidKey)],
      }
    }
    if (op.op === 'rewrite_call') {
      const { call, ...rest } = op
      return { ...rest, call_h: op.call_h ?? (call ? uidKey(call) : undefined) }
    }
    return op
  })
}

/** Reasons whose removed rows are tombstoned (never written again under the same uid). */
const TOMBSTONE_REASONS: ReadonlySet<string> = new Set(['person_request', 'secret_leak', 'legal'])

export class PurgeError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message) }
}

// ── Reading a call back as a NormalizedCall ─────────────────────────────────

interface CallRow {
  id: number; uid: string; source: NormalizedCall['source']; title: string; started_at: string; ended_at: string | null
  meeting_type: MeetingType; company: string | null; company_key: string | null; attendees: string
  recording_url: string | null; source_url: string | null; visibility: 'workspace' | 'restricted'; retention: string
  consent_basis: string | null; ingested_by: string
}

interface SegRow {
  id: number; seq: number; speaker: string | null; speaker_label: string | null; side: NormalizedCallSegment['side']
  start_ms: number | null; end_ms: number | null; text: string
}

export interface StoredCall {
  id: number
  call: NormalizedCall
  segments: SegRow[]
}

function parseAttendees(raw: string): NonNullable<NormalizedCall['attendees']> {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter(a => a && typeof a === 'object') : []
  } catch {
    return []
  }
}

/**
 * A stored call as the NormalizedCall that would re-create it: same uid, source, times,
 * attendees, links and (already redacted) text, with the latest `retype` / `recompany`
 * correction applied. Used to rewrite a call, move it between files and merge workspaces.
 */
export function readStoredCall(db: Database.Database, callId: number): StoredCall | null {
  const c = db.prepare(
    `SELECT id, uid, source, title, started_at, ended_at, meeting_type, company, company_key, attendees, recording_url,
            source_url, visibility, retention, consent_basis, ingested_by FROM calls WHERE id = ?`,
  ).get(callId) as CallRow | undefined
  if (!c) return null
  const segments = db.prepare(
    `SELECT id, seq, speaker, speaker_label, side, start_ms, end_ms, text FROM call_segments WHERE call_id = ? ORDER BY seq`,
  ).all(callId) as SegRow[]
  const links = db.prepare(`SELECT action, card_id, value FROM call_links WHERE call_id = ? ORDER BY id`).all(callId) as Array<{ action: string; card_id: number | null; value: string | null }>
  const cards = new Set<number>()
  let meetingType = c.meeting_type
  let company = c.company
  for (const l of links) {
    if (l.action === 'link' && l.card_id) cards.add(l.card_id)
    else if (l.action === 'unlink' && l.card_id) cards.delete(l.card_id)
    else if (l.action === 'retype' && l.value && (MEETING_TYPES as readonly string[]).includes(l.value)) meetingType = l.value as MeetingType
    else if (l.action === 'recompany') company = l.value
  }
  const start = Date.parse(c.started_at)
  const at = (ms: number | null) => (ms === null || Number.isNaN(start) ? null : new Date(start + ms).toISOString())
  return {
    id: c.id,
    segments,
    call: {
      uid: c.uid,
      source: c.source,
      title: c.title,
      started_at: c.started_at,
      ended_at: c.ended_at,
      meeting_type: meetingType,
      company,
      company_key: c.company_key,
      attendees: parseAttendees(c.attendees),
      recording_url: c.recording_url,
      source_url: c.source_url,
      visibility: c.visibility,
      retention: c.retention,
      consent_basis: c.consent_basis,
      segments: segments.map(s => ({ seq: s.seq, speaker: s.speaker, speaker_label: s.speaker_label, side: s.side, start: at(s.start_ms), end: at(s.end_ms), text: s.text })),
      links: { card_ids: [...cards] },
      ingested_by: c.ingested_by,
    },
  }
}

// ── Resolving ops to rows ───────────────────────────────────────────────────

interface Selection {
  events: Set<number>
  calls: Set<number>
  /** Calls deleted whole and appended again without the dropped turns / attendees. */
  rewrites: Array<{ call: NormalizedCall; droppedSegments: SegRow[]; droppedAttendees: number }>
}

function idsBy(db: Database.Database, sql: string, ...params: unknown[]): number[] {
  return (db.prepare(sql).all(...params) as Array<{ id: number }>).map(r => r.id)
}

function isoOrThrow(v: unknown): string {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  if (Number.isNaN(t)) throw new PurgeError('bad_op', 'a retention cut-off is not a valid time')
  return new Date(t).toISOString()
}

/** Read-only: which rows the ops name in this file. Works on a reader or the writer. */
function resolveOps(db: Database.Database, ops: PurgeOp[]): Selection {
  const sel: Selection = { events: new Set(), calls: new Set(), rewrites: [] }
  const evByUid = db.prepare('SELECT id FROM events WHERE uid = ?')
  const callByUid = db.prepare('SELECT id FROM calls WHERE uid = ?')
  const toolKinds = TOOL_RESULT_KINDS as readonly string[]
  // Hashed uids (a ledger replay): one scan of the file's uids, only when needed.
  let evKeys: Map<string, number> | null = null
  let callKeys: Map<string, number> | null = null
  const keyed = (table: 'events' | 'calls'): Map<string, number> => {
    const m = new Map<string, number>()
    for (const r of db.prepare(`SELECT id, uid FROM ${table}`).iterate() as IterableIterator<{ id: number; uid: string }>) m.set(uidKey(r.uid), r.id)
    return m
  }
  const callId = (uid?: string, h?: string): number | undefined => {
    if (uid) return (callByUid.get(uid) as { id: number } | undefined)?.id
    if (h) return (callKeys ??= keyed('calls')).get(h)
    return undefined
  }
  for (const op of ops) {
    if (!op || typeof op !== 'object') throw new PurgeError('bad_op', 'a purge operation must be an object')
    switch (op.op) {
      case 'delete': {
        for (const uid of op.events ?? []) {
          const r = evByUid.get(uid) as { id: number } | undefined
          if (r) sel.events.add(r.id)
        }
        for (const h of op.events_h ?? []) {
          const id = (evKeys ??= keyed('events')).get(h)
          if (id) sel.events.add(id)
        }
        for (const uid of op.calls ?? []) {
          const id = callId(uid)
          if (id) sel.calls.add(id)
        }
        for (const h of op.calls_h ?? []) {
          const id = callId(undefined, h)
          if (id) sel.calls.add(id)
        }
        break
      }
      case 'rewrite_call': {
        const cid = callId(op.call, op.call_h)
        const r = cid ? { id: cid } : undefined
        if (!r || sel.calls.has(r.id)) break
        const stored = readStoredCall(db, r.id)
        if (!stored) break
        const dropSeq = new Set(op.drop_seqs ?? [])
        const dropAtt = new Set(op.drop_attendees ?? [])
        const keepSegs = stored.call.segments.filter(s => !dropSeq.has(s.seq))
        const droppedSegments = stored.segments.filter(s => dropSeq.has(s.seq))
        const attendees = stored.call.attendees ?? []
        const keepAtt = attendees.filter(a => !dropAtt.has(attendeeKey(a)))
        const droppedAttendees = attendees.length - keepAtt.length
        if (droppedSegments.length === 0 && droppedAttendees === 0 && !op.clear_title) break
        sel.calls.add(r.id)
        if (keepSegs.length === 0) break // nothing left worth keeping: the call goes whole
        const title = op.clear_title ? `Call on ${stored.call.started_at.slice(0, 10)} (title removed on request)` : stored.call.title
        sel.rewrites.push({ call: { ...stored.call, title, attendees: keepAtt, segments: keepSegs }, droppedSegments, droppedAttendees })
        break
      }
      case 'retention': {
        const before = isoOrThrow(op.before)
        if (op.scope === 'calls') {
          const types = (op.meeting_types ?? []).filter(t => (MEETING_TYPES as readonly string[]).includes(t))
          if (types.length) {
            for (const id of idsBy(db, `SELECT id FROM calls WHERE started_at < ? AND meeting_type IN (${types.map(() => '?').join(',')})`, before, ...types)) sel.calls.add(id)
          }
        } else if (op.scope === 'tool_results') {
          for (const id of idsBy(db, `SELECT id FROM events WHERE occurred_at < ? AND kind IN (${toolKinds.map(() => '?').join(',')})`, before, ...toolKinds)) sel.events.add(id)
        } else if (op.scope === 'events') {
          const skip = [...toolKinds, ...NEVER_RETAINED_AWAY]
          for (const id of idsBy(db, `SELECT id FROM events WHERE occurred_at < ? AND call_id IS NULL AND kind NOT IN (${skip.map(() => '?').join(',')})`, before, ...skip)) sel.events.add(id)
        } else {
          throw new PurgeError('bad_op', 'unknown retention scope')
        }
        break
      }
      case 'everything': {
        for (const id of idsBy(db, `SELECT id FROM events WHERE kind != 'memory.purged'`)) sel.events.add(id)
        for (const id of idsBy(db, 'SELECT id FROM calls')) sel.calls.add(id)
        break
      }
      default:
        throw new PurgeError('bad_op', `unknown purge operation ${JSON.stringify((op as { op?: unknown }).op)}`)
    }
  }
  return sel
}

/** What the ops would remove from a file, without removing anything (dry run / preview). */
export function previewPurge(target: string | MemoryFileRef, ops: PurgeOp[]): PurgeCounts {
  const ref = toMemoryFileRef(target)
  const file = memoryFilePath(ref)
  if (!fs.existsSync(file)) return zero()
  const db = memoryWriterForPurge(ref) // replays the ledger first, so a preview counts what is really there
  return countSelection(db, resolveOps(db, ops)).counts
}

function countSelection(db: Database.Database, sel: Selection): { counts: PurgeCounts; callEventIds: number[] } {
  const counts = zero()
  const callIds = [...sel.calls]
  const rewritten = new Set(sel.rewrites.map(r => r.call.uid))
  const callEventIds: number[] = []
  const evOfCall = db.prepare('SELECT id FROM events WHERE call_id = ?')
  const segCount = db.prepare('SELECT COUNT(*) AS n FROM call_segments WHERE call_id = ?')
  const linkCount = db.prepare('SELECT COUNT(*) AS n FROM call_links WHERE call_id = ?')
  const uidOf = db.prepare('SELECT uid FROM calls WHERE id = ?')
  for (const id of callIds) {
    for (const r of evOfCall.all(id) as Array<{ id: number }>) callEventIds.push(r.id)
    const uid = (uidOf.get(id) as { uid: string } | undefined)?.uid
    if (uid && rewritten.has(uid)) continue
    counts.calls++
    counts.segments += (segCount.get(id) as { n: number }).n
    counts.links += (linkCount.get(id) as { n: number }).n
  }
  for (const r of sel.rewrites) {
    counts.segments += r.droppedSegments.length
    counts.attendees += r.droppedAttendees
  }
  const ofCalls = new Set(callEventIds)
  counts.events = [...sel.events].filter(id => !ofCalls.has(id)).length
  return { counts, callEventIds }
}

// ── Applying ops (inside the caller's transaction) ──────────────────────────

interface ApplyMeta {
  ledgerId: number | null
  reason: PurgeReason
  requestedBy: string
  approvedBy: string | null
  summary: string
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
}

function columnsOf(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).map(c => c.name))
}

function hashRemoved(db: Database.Database, eventIds: number[], callIds: number[], rewrites: Selection['rewrites']): string | null {
  const h = crypto.createHash('sha256')
  let any = false
  const ev = db.prepare('SELECT uid, title, body, meta FROM events WHERE id = ?')
  for (const id of [...eventIds].sort((a, b) => a - b)) {
    const r = ev.get(id) as { uid: string; title: string; body: string; meta: string } | undefined
    if (r) { h.update(`e\0${r.uid}\0${r.title}\0${r.body}\0${r.meta}\n`); any = true }
  }
  const rewritten = new Set(rewrites.map(r => r.call.uid))
  const call = db.prepare('SELECT uid, title, attendees FROM calls WHERE id = ?')
  const segs = db.prepare('SELECT seq, speaker, text FROM call_segments WHERE call_id = ? ORDER BY seq')
  for (const id of [...callIds].sort((a, b) => a - b)) {
    const c = call.get(id) as { uid: string; title: string; attendees: string } | undefined
    if (!c || rewritten.has(c.uid)) continue
    h.update(`c\0${c.uid}\0${c.title}\0${c.attendees}\n`)
    for (const s of segs.all(id) as Array<{ seq: number; speaker: string | null; text: string }>) h.update(`s\0${s.seq}\0${s.speaker ?? ''}\0${s.text}\n`)
    any = true
  }
  for (const r of rewrites) {
    h.update(`r\0${r.call.uid}\n`)
    for (const s of r.droppedSegments) h.update(`s\0${s.seq}\0${s.speaker ?? ''}\0${s.text}\n`)
    any = true
  }
  return any ? h.digest('hex') : null
}

/** Digests that cite a removed row (they would quote it); 902186 rebuilds them. */
function deleteCitingDigests(db: Database.Database, eventIds: Set<number>, segmentIds: Set<number>, callIds: Set<number>): number {
  if (!tableExists(db, 'digests')) return 0
  const rows = db.prepare('SELECT id, scope, scope_key, cites FROM digests').all() as Array<{ id: number; scope: string; scope_key: string; cites: string }>
  const del = db.prepare('DELETE FROM digests WHERE id = ?')
  let n = 0
  for (const d of rows) {
    let hit = d.scope === 'call' && callIds.has(Number(String(d.scope_key).replace(/^r/, '')))
    if (!hit) {
      let cites: unknown = []
      try { cites = JSON.parse(d.cites) } catch { cites = [] }
      const list = Array.isArray(cites) ? cites : []
      hit = list.some(c => {
        if (typeof c === 'number') return eventIds.has(c)
        if (typeof c === 'string') {
          const m = /^(?:ev\s*)?r?(\d+)$/.exec(c.trim())
          const s = /^seg(?:ment)?[:\s]*r?(\d+)$/i.exec(c.trim())
          return (m && eventIds.has(Number(m[1]))) || (s && segmentIds.has(Number(s[1])))
        }
        if (c && typeof c === 'object') {
          const o = c as Record<string, unknown>
          // The index layer's shape (MemoryDigestCite, card 902186): { kind: 'event' | 'segment', id }.
          if (typeof o.id === 'number' && (o.kind === 'event' || o.kind === 'segment')) {
            return o.kind === 'event' ? eventIds.has(o.id) : segmentIds.has(o.id)
          }
          return (typeof o.event === 'number' && eventIds.has(o.event)) || (typeof o.event_id === 'number' && eventIds.has(o.event_id))
            || (typeof o.segment === 'number' && segmentIds.has(o.segment)) || (typeof o.segment_id === 'number' && segmentIds.has(o.segment_id))
            || (typeof o.call === 'number' && callIds.has(o.call)) || (typeof o.call_id === 'number' && callIds.has(o.call_id))
        }
        return false
      })
    }
    if (hit) { del.run(d.id); n++ }
  }
  return n
}

/** `entity_refs` (card 902186) when it exists: rows pointing at a removed event, segment or call. */
function deleteEntityRefs(db: Database.Database, eventIds: Set<number>, segmentIds: Set<number>, callIds: Set<number>): void {
  if (!tableExists(db, 'entity_refs')) return
  const cols = columnsOf(db, 'entity_refs')
  const pairs: Array<[string, Set<number>]> = [['event_id', eventIds], ['segment_id', segmentIds], ['call_segment_id', segmentIds], ['call_id', callIds]]
  for (const [col, ids] of pairs) {
    if (!cols.has(col)) continue
    const del = db.prepare(`DELETE FROM entity_refs WHERE ${col} = ?`)
    for (const id of ids) del.run(id)
  }
}

function setLedgerCursor(db: Database.Database, ledgerId: number | null): void {
  if (ledgerId === null) return
  db.prepare(
    `INSERT INTO ingest_cursors (source, cursor, updated_at) VALUES ('purge_ledger', ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       cursor = CASE WHEN CAST(excluded.cursor AS INTEGER) > CAST(ingest_cursors.cursor AS INTEGER) THEN excluded.cursor ELSE ingest_cursors.cursor END,
       updated_at = excluded.updated_at`,
  ).run(String(ledgerId), new Date().toISOString())
}

export function ledgerCursorOf(db: Database.Database): number {
  const r = db.prepare(`SELECT cursor FROM ingest_cursors WHERE source = 'purge_ledger'`).get() as { cursor: string } | undefined
  const n = Number(r?.cursor ?? 0)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** Must run inside a transaction on the file's writer handle. */
function applyOps(db: Database.Database, ref: MemoryFileRef, ops: PurgeOp[], meta: ApplyMeta): { counts: PurgeCounts; sha: string | null } {
  const sel = resolveOps(db, ops)
  const { counts, callEventIds } = countSelection(db, sel)
  const callIds = new Set(sel.calls)
  const eventIds = new Set([...sel.events, ...callEventIds])
  const segmentIds = new Set<number>()
  if (callIds.size) {
    const segIds = db.prepare('SELECT id FROM call_segments WHERE call_id = ?')
    for (const c of callIds) for (const r of segIds.all(c) as Array<{ id: number }>) segmentIds.add(r.id)
  }
  if (eventIds.size === 0 && callIds.size === 0) {
    setLedgerCursor(db, meta.ledgerId)
    return { counts, sha: null }
  }
  const sha = hashRemoved(db, [...sel.events], [...callIds], sel.rewrites)

  // Tombstones (forgotten on request): the uid of every standalone event and every call
  // that goes WHOLE. A rewritten call keeps its uid, so it is not tombstoned.
  if (TOMBSTONE_REASONS.has(meta.reason)) {
    const rewritten = new Set(sel.rewrites.map(r => r.call.uid))
    const tomb = db.prepare('INSERT OR IGNORE INTO purged_uids (uid_key, ledger_id) VALUES (?, ?)')
    const evUid = db.prepare('SELECT uid FROM events WHERE id = ?')
    const callUid = db.prepare('SELECT uid FROM calls WHERE id = ?')
    for (const id of sel.events) {
      const u = (evUid.get(id) as { uid: string } | undefined)?.uid
      if (u) tomb.run(uidKey(u), meta.ledgerId)
    }
    for (const id of callIds) {
      const u = (callUid.get(id) as { uid: string } | undefined)?.uid
      if (u && !rewritten.has(u)) tomb.run(uidKey(u), meta.ledgerId)
    }
  }

  // 1. grants (one transaction: they are gone again before it commits)
  const grant = db.prepare('INSERT OR IGNORE INTO purge_grants (target) VALUES (?)')
  for (const id of eventIds) grant.run(`events:${id}`)
  for (const id of callIds) {
    grant.run(`calls:${id}`)
    grant.run(`call_segments:call=${id}`)
    grant.run(`call_links:call=${id}`)
  }
  // 2. dependents first, then the rows (FTS entries go by the AFTER DELETE triggers)
  deleteEntityRefs(db, eventIds, segmentIds, callIds)
  counts.digests = deleteCitingDigests(db, eventIds, segmentIds, callIds)
  const delLinks = db.prepare('DELETE FROM call_links WHERE call_id = ?')
  const delSegs = db.prepare('DELETE FROM call_segments WHERE call_id = ?')
  for (const id of callIds) { delLinks.run(id); delSegs.run(id) }
  const delEvent = db.prepare('DELETE FROM events WHERE id = ?')
  for (const id of eventIds) delEvent.run(id)
  const delCall = db.prepare('DELETE FROM calls WHERE id = ?')
  for (const id of callIds) delCall.run(id)
  // 3. no grant outlives the deletes
  db.prepare('DELETE FROM purge_grants').run()

  // 4. a call that only lost some turns comes back without them (same uid, same file)
  if (ref.kind !== 'person') {
    for (const r of sel.rewrites) {
      appendCall(ref.workspace, { ...r.call, visibility: ref.kind === 'restricted' ? 'restricted' : 'workspace' })
    }
  }

  // 5. the record: counts + hash, never the content
  const removed = counts.events + counts.calls + counts.segments + counts.links + counts.digests + counts.attendees
  const at = new Date().toISOString()
  const target = [
    counts.events ? `events:${counts.events}` : '',
    counts.calls ? `calls:${counts.calls}` : '',
    counts.segments ? `call_segments:${counts.segments}` : '',
    counts.attendees ? `attendees:${counts.attendees}` : '',
  ].filter(Boolean).join(',') || 'none'
  db.prepare(
    `INSERT INTO purges (target, reason, requested_by, approved_by, at, rows_removed, content_sha256, ledger_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(target, meta.reason, meta.requestedBy, meta.approvedBy, at, removed, sha, meta.ledgerId)
  appendEvents(ref, [{
    uid: `purge:${meta.ledgerId ?? `local:${at}`}`,
    occurred_at: at,
    kind: 'memory.purged',
    actor_type: meta.requestedBy.startsWith('user:') ? 'person' : 'system',
    actor: meta.requestedBy,
    title: `Purged ${removed} row${removed === 1 ? '' : 's'} (${meta.reason})`,
    body: meta.summary,
    meta: { reason: meta.reason, ledger_id: meta.ledgerId, counts, content_sha256: sha, approved_by: meta.approvedBy },
  }])
  setLedgerCursor(db, meta.ledgerId)
  return { counts, sha }
}

// ── Ledger (main database) ──────────────────────────────────────────────────

function ledgerAvailable(main: Database.Database): boolean {
  return !!main.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_purge_ledger'`).get()
}

function safeSummary(s: string | undefined): string {
  return String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300)
}

/** FTS optimize + WAL truncate. Returns false when it did not finish (retried on the next open). */
function cleanupFile(db: Database.Database): boolean {
  try {
    return optimizeMemoryFts(db).truncated
  } catch (err) {
    console.warn('[memory-log] purge clean-up did not finish:', err instanceof Error ? err.name : 'error')
    return false
  }
}

/** Append one applied purge to the journal next to the database (no content: hashed ops). */
function journalAppend(entry: Record<string, unknown>): void {
  const file = path.join(purgeStateDir(), PURGE_JOURNAL_FILE)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })
}

/**
 * Run one recorded purge on one memory file. Throws PurgeError for a bad request; any
 * other failure in the transaction marks the ledger row failed (nothing was removed: the
 * transaction rolled back) and is rethrown. A file that does not exist has nothing to purge.
 */
export function executePurge(req: PurgeRequest, opts: { db?: Database.Database } = {}): PurgeResult {
  const ref = toMemoryFileRef(req.file)
  if (!(PURGE_REASONS as readonly string[]).includes(req.reason)) throw new PurgeError('bad_reason', `unknown purge reason ${JSON.stringify(req.reason)}`)
  if (typeof req.requestedBy !== 'string' || !req.requestedBy.trim()) throw new PurgeError('requested_by_required', 'a purge needs requested_by')
  if (!Array.isArray(req.ops) || req.ops.length === 0) throw new PurgeError('no_ops', 'a purge needs at least one operation')
  const main = opts.db ?? getDb()
  if (!ledgerAvailable(main)) throw new PurgeError('ledger_missing', 'the purge ledger table is missing from the main database', 500)
  if (!fs.existsSync(memoryFilePath(ref))) return { file: ref, ledger_id: null, rows_removed: 0, counts: zero(), content_sha256: null, cleanup: 'done' }

  // Open (and replay) BEFORE this purge's ledger row exists, so the replay never applies it twice.
  const db = memoryWriterForPurge(ref)
  const summary = safeSummary(req.summary)
  const stored = ledgerOps(req.ops)
  const jid = crypto.randomUUID()
  const createdAt = new Date().toISOString()
  const ledgerId = Number(main.prepare(
    `INSERT INTO memory_purge_ledger (jid, file, reason, ops, summary, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(jid, memoryFileKey(ref), req.reason, JSON.stringify(stored), summary, req.requestedBy, createdAt).lastInsertRowid)
  let out: { counts: PurgeCounts; sha: string | null }
  try {
    out = db.transaction(() => applyOps(db, ref, req.ops, {
      ledgerId, reason: req.reason, requestedBy: req.requestedBy, approvedBy: req.approvedBy ?? null, summary,
    }))()
  } catch (err) {
    const msg = err instanceof PurgeError ? err.message : (err instanceof Error ? err.message : String(err))
    main.prepare(`UPDATE memory_purge_ledger SET status = 'failed', error = ? WHERE id = ?`).run(msg.slice(0, 300), ledgerId)
    throw err
  }
  const removed = Object.values(out.counts).reduce((a, b) => a + b, 0)
  const cleanup: PurgeResult['cleanup'] = removed > 0 && !cleanupFile(db) ? 'pending' : 'done'
  main.prepare(
    `UPDATE memory_purge_ledger SET status = 'applied', rows_removed = ?, content_sha256 = ?, applied_at = ?, error = ? WHERE id = ?`,
  ).run(removed, out.sha, new Date().toISOString(), cleanup === 'pending' ? 'cleanup_pending' : null, ledgerId)
  // The journal survives a restore of an older main database (install/backup.sh keeps the current one).
  try {
    journalAppend({ jid, file: memoryFileKey(ref), reason: req.reason, ops: stored, summary, requested_by: req.requestedBy, created_at: createdAt })
  } catch (err) {
    console.warn('[memory-log] purge journal not written:', err instanceof Error ? err.name : 'error')
  }
  return { file: ref, ledger_id: ledgerId, rows_removed: removed, counts: out.counts, content_sha256: out.sha, cleanup }
}

let journalSynced: string | null = null

/** Tests only: read the journal again on the next open. */
export function resetPurgeJournalSync(): void {
  journalSynced = null
}

/**
 * Put back into the main database every journal entry it does not hold (an older main
 * database was restored). Once per process; such rows get new ids, newer than anything a
 * restored memory file has applied, so the replay below applies them.
 */
export function syncPurgeJournal(main: Database.Database): number {
  const file = path.join(purgeStateDir(), PURGE_JOURNAL_FILE)
  if (journalSynced === file) return 0
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { journalSynced = file; return 0 }
  const has = main.prepare('SELECT 1 FROM memory_purge_ledger WHERE jid = ?')
  const ins = main.prepare(
    `INSERT INTO memory_purge_ledger (jid, file, reason, ops, summary, requested_by, status, created_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, 'applied', ?, ?)`,
  )
  let added = 0
  main.transaction(() => {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let e: Record<string, unknown>
      try { e = JSON.parse(line) } catch { continue }
      if (typeof e.jid !== 'string' || typeof e.file !== 'string' || !(PURGE_REASONS as readonly string[]).includes(String(e.reason))) continue
      if (has.get(e.jid)) continue
      ins.run(e.jid, e.file, e.reason, JSON.stringify(e.ops ?? []), String(e.summary ?? ''), String(e.requested_by ?? 'journal'), String(e.created_at ?? ''), new Date().toISOString())
      added++
    }
  })()
  journalSynced = file
  if (added) console.log(`[memory-log] restored ${added} purge ledger row(s) from the journal`)
  return added
}

interface LedgerRow { id: number; reason: PurgeReason; ops: string; summary: string; requested_by: string; status: string }

/**
 * Apply every ledger row of this file newer than the file's own cursor (a file restored
 * from a backup taken before those purges). Idempotent: a row whose targets are already
 * gone removes nothing. Returns how many ledger rows were applied.
 */
export function replayPurgeLedger(target: string | MemoryFileRef, db?: Database.Database, main?: Database.Database): number {
  const ref = toMemoryFileRef(target)
  const m = main ?? getDb()
  if (!ledgerAvailable(m)) return 0
  syncPurgeJournal(m)
  const w = db ?? memoryWriterForPurge(ref)
  const cursor = ledgerCursorOf(w)
  const rows = m.prepare(
    `SELECT id, reason, ops, summary, requested_by, status FROM memory_purge_ledger WHERE file = ? AND id > ? AND status != 'failed' ORDER BY id`,
  ).all(memoryFileKey(ref), cursor) as LedgerRow[]
  let removedAny = false
  for (const row of rows) {
    let ops: PurgeOp[]
    try { ops = JSON.parse(row.ops) } catch { continue }
    const out = w.transaction(() => applyOps(w, ref, ops, {
      ledgerId: row.id, reason: row.reason, requestedBy: row.requested_by, approvedBy: null, summary: `${row.summary} (replayed after a restore)`.trim(),
    }))()
    if (Object.values(out.counts).some(n => n > 0)) removedAny = true
    if (row.status === 'pending') m.prepare(`UPDATE memory_purge_ledger SET status = 'applied', applied_at = ? WHERE id = ?`).run(new Date().toISOString(), row.id)
  }
  const pending = m.prepare(`SELECT id FROM memory_purge_ledger WHERE file = ? AND error = 'cleanup_pending'`).all(memoryFileKey(ref)) as Array<{ id: number }>
  if (removedAny || pending.length) {
    if (!cleanupFile(w)) throw new Error(`memory-log: purge clean-up of ${memoryFileKey(ref)} did not finish; the file stays closed until it does`)
    if (pending.length) m.prepare(`UPDATE memory_purge_ledger SET error = NULL WHERE file = ? AND error = 'cleanup_pending'`).run(memoryFileKey(ref))
  }
  if (rows.length) console.log(`[memory-log] replayed ${rows.length} purge ledger row(s) on ${memoryFileKey(ref)}`)
  return rows.length
}

/** Ledger rows (no content) for one file key or all files. */
export function listPurgeLedger(opts: { files?: string[]; limit?: number } = {}, main: Database.Database = getDb()): Array<Record<string, unknown>> {
  if (!ledgerAvailable(main)) return []
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 500)
  const rows = opts.files && opts.files.length
    ? main.prepare(
      `SELECT id, file, reason, summary, requested_by, status, rows_removed, content_sha256, created_at, applied_at
         FROM memory_purge_ledger WHERE file IN (${opts.files.map(() => '?').join(',')}) ORDER BY id DESC LIMIT ?`,
    ).all(...opts.files, limit)
    : main.prepare(
      `SELECT id, file, reason, summary, requested_by, status, rows_removed, content_sha256, created_at, applied_at
         FROM memory_purge_ledger ORDER BY id DESC LIMIT ?`,
    ).all(limit)
  return rows as Array<Record<string, unknown>>
}

// Every memory file opened in a process that loaded this module replays its ledger first.
registerMemoryUidKey(uidKey)
// A process with no main database (a unit test of the store alone) has no ledger to replay.
registerMemoryFileOpenHook((ref, db) => {
  let main: Database.Database
  try { main = getDb() } catch { return }
  replayPurgeLedger(ref, db, main)
})
