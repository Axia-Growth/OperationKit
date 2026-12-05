/**
 * Privacy operations on the event log (obj 902185, docs/design/EVENT-LOG-MEMORY.md §12).
 * Every removal here is a recorded purge (purge.ts): rows really deleted, FTS optimized,
 * WAL truncated, a `purges` row + `memory.purged` event in the file and a ledger row in
 * the main database. Nothing here edits a row in place.
 *
 *   forgetPerson      every call turn where a named attendee or an email appears (spoken by
 *                     them, or their name / address in the text), and that attendee in the
 *                     call's attendee list; a title naming them is replaced. Both the
 *                     workspace file and the restricted file. reason person_request.
 *   forgetCompany     whole calls of a company (company, company key or an attendee at its
 *                     domain). reason person_request.
 *   forgetMyMessages  one person's own bot-chat rows (their person file), optionally one bot
 *                     or before a date. reason person_request. Clearing a chat is not this.
 *   changeCallVisibility  move one call between `<ws>.db` and `<ws>.restricted.db`: append it
 *                     to the other file, then purge it from this one (visibility_change).
 *   applyCallVisibilityPolicy  move every call whose meeting type the workspace setting now
 *                     marks restricted into the restricted file (tightens only).
 *   recordCardMove    a card that changed workspace gets a `card.moved` event in BOTH files;
 *                     its history stays where it was written.
 *   mergeWorkspaceMemory  a workspace merge copies the old files' rows into the new ones (new
 *                     uids, `meta.from`) and then purges the old files (workspace_removed).
 *
 * Summaries written to the ledger and the purge record never name the person or company:
 * they say what kind of request it was and how many rows went.
 */
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import { getDb } from '../../db/index.js'
import {
  CITE_PREFIX,
  MEETING_TYPES,
  MEMORY_EVENT_KIND_GROUPS,
  type CallVisibility,
  type MeetingType,
  type MemoryEventInput,
  type MemoryFileRef,
} from '../../../../shared/memory-log.js'
import { appendCall, appendEvents, memoryFilePath, toMemoryFileRef, withMemoryReader } from './store.js'
import { attendeeKey, executePurge, previewPurge, readStoredCall, PurgeError, type PurgeCounts, type PurgeOp, type PurgeResult } from './purge.js'
import { visibilityForType } from './calls/directory.js'
import { quotePhrases } from './transcript-guard.js'
import { memoryLogEnabled } from './ingest/settings.js'

type CallFile = 'workspace' | 'restricted'
const CALL_FILES: CallFile[] = ['workspace', 'restricted']

const fileRef = (kind: CallFile, workspace: string): MemoryFileRef => ({ kind, workspace })

export interface FilePlan {
  file: MemoryFileRef
  ops: PurgeOp[]
  preview: PurgeCounts
}

export interface PrivacyOutcome {
  dry_run: boolean
  files: Array<{ file: string; preview: PurgeCounts; ledger_id?: number | null; rows_removed?: number }>
  rows_removed: number
}

function fileLabel(f: MemoryFileRef): string {
  return f.kind === 'person' ? `person:${f.userId}` : `${f.kind}:${f.workspace}`
}

function total(c: PurgeCounts): number {
  return c.events + c.calls + c.segments + c.links + c.digests + c.attendees
}

function runPlans(plans: FilePlan[], opts: { dryRun: boolean; reason: 'person_request' | 'visibility_change' | 'workspace_removed'; requestedBy: string; summary: string; db?: Database.Database }): PrivacyOutcome {
  const out: PrivacyOutcome = { dry_run: opts.dryRun, files: [], rows_removed: 0 }
  for (const p of plans) {
    if (opts.dryRun) {
      out.files.push({ file: fileLabel(p.file), preview: p.preview })
      continue
    }
    const r: PurgeResult = executePurge({ file: p.file, reason: opts.reason, requestedBy: opts.requestedBy, ops: p.ops, summary: opts.summary }, { db: opts.db })
    out.files.push({ file: fileLabel(p.file), preview: r.counts, ledger_id: r.ledger_id, rows_removed: r.rows_removed })
    out.rows_removed += r.rows_removed
  }
  return out
}

// ── Copies of a call's words elsewhere in the file ──────────────────────────

/** Kinds that belong to a call (handled with the call) or record a purge: never removed as copies. */
const NOT_A_COPY = ['memory.purged', 'call.recorded', 'call.linked']

/**
 * Standalone events (not part of a call) that repeat one of `texts`: a worker's
 * `session.tool_result` of a memory_read, a pasted quote in a card message. Found by an FTS
 * phrase query on the first and last 8 words of each text.
 */
export function eventUidsQuoting(db: Database.Database, texts: string[]): string[] {
  const out = new Set<string>()
  const stmt = db.prepare(
    `SELECT e.uid FROM events_fts JOIN events e ON e.id = events_fts.rowid
      WHERE events_fts MATCH ? AND e.call_id IS NULL AND e.kind NOT IN (${NOT_A_COPY.map(() => '?').join(',')})`,
  )
  for (const t of texts) {
    for (const phrase of quotePhrases(t)) {
      try {
        for (const r of stmt.all(`"${phrase}"`, ...NOT_A_COPY) as Array<{ uid: string }>) out.add(r.uid)
      } catch { /* a phrase FTS cannot read is no match */ }
    }
  }
  return [...out]
}

/** Standalone events whose title or body names the person (name or email), for forget-a-person. */
function eventUidsNaming(db: Database.Database, m: PersonMatcher, names: string[]): string[] {
  const needles = [...new Set([m.email, m.name, ...names].filter((x): x is string => !!x && x.length >= 3))]
  if (!needles.length) return []
  const res = names.filter(n => n.length >= 3).map(nameRegex)
  const out = new Set<string>()
  const stmt = db.prepare(
    `SELECT uid, title, body FROM events WHERE (title LIKE ? OR body LIKE ?) AND call_id IS NULL
        AND kind NOT IN (${NOT_A_COPY.map(() => '?').join(',')})`,
  )
  for (const n of needles) {
    const like = `%${n}%`
    for (const r of stmt.all(like, like, ...NOT_A_COPY) as Array<{ uid: string; title: string; body: string }>) {
      if (mentions(m, r.title, res) || mentions(m, r.body, res)) out.add(r.uid)
    }
  }
  return [...out]
}

// ── Forget a person ─────────────────────────────────────────────────────────

export interface ForgetPersonInput { name?: unknown; email?: unknown }

interface PersonMatcher { email: string | null; name: string | null; nameRe: RegExp | null }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function personMatcher(input: ForgetPersonInput): PersonMatcher {
  const email = typeof input.email === 'string' && input.email.trim() ? input.email.trim().toLowerCase() : null
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().replace(/\s+/g, ' ') : null
  if (!email && !name) throw new PurgeError('person_required', 'name or email is required')
  if (email && (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new PurgeError('bad_email', 'email is not an email address')
  if (name && (name.length < 3 || name.length > 200)) throw new PurgeError('bad_name', 'name must be 3-200 characters')
  const nameRe = name ? nameRegex(name) : null
  return { email, name, nameRe }
}

function nameRegex(name: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name.trim()).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
}

function mentions(m: PersonMatcher, text: string | null | undefined, alsoNames: RegExp[] = []): boolean {
  if (!text) return false
  if (m.nameRe && m.nameRe.test(text)) return true
  if (alsoNames.some(re => re.test(text))) return true
  return !!m.email && text.toLowerCase().includes(m.email)
}

/** Read-only: which calls and turns name this person, per file. */
export function planForgetPerson(workspace: string, input: ForgetPersonInput): FilePlan[] {
  const m = personMatcher(input)
  const plans: FilePlan[] = []
  for (const kind of CALL_FILES) {
    const ref = fileRef(kind, workspace)
    const ops = withMemoryReader(ref, db => {
      const likes: string[] = []
      if (m.email) likes.push(`%${m.email}%`)
      if (m.name) likes.push(`%${m.name}%`)
      const cand = new Set<number>()
      for (const like of likes) {
        for (const r of db.prepare(
          `SELECT id FROM calls WHERE attendees LIKE ? OR title LIKE ?
           UNION SELECT call_id AS id FROM call_segments WHERE text LIKE ? OR speaker LIKE ? OR speaker_label LIKE ?`,
        ).all(like, like, like, like, like) as Array<{ id: number }>) cand.add(r.id)
      }
      if (m.name) {
        // the name may be split across whitespace differently in the text: also try the first word
        const first = m.name.split(' ')[0]
        if (first.length >= 3) {
          for (const r of db.prepare(`SELECT DISTINCT call_id AS id FROM call_segments WHERE text LIKE ? OR speaker LIKE ?`).all(`%${first}%`, `%${first}%`) as Array<{ id: number }>) cand.add(r.id)
        }
      }
      const out: PurgeOp[] = []
      const droppedTexts: string[] = []
      const knownNames: string[] = []
      for (const id of [...cand].sort((a, b) => a - b)) {
        const stored = readStoredCall(db, id)
        if (!stored) continue
        const atts = stored.call.attendees ?? []
        const hit = atts.filter(a => (m.email && (a.email ?? '').trim().toLowerCase() === m.email) || (m.name && (a.name ?? '').trim().toLowerCase() === m.name.toLowerCase()))
        const voices = new Set<string>()
        if (m.name) voices.add(m.name.toLowerCase())
        for (const a of hit) {
          if (a.name) voices.add(a.name.trim().toLowerCase())
          for (const l of a.speaker_labels ?? []) voices.add(String(l).trim().toLowerCase())
        }
        // An attendee matched by email is also forgotten by the full name they had on the call.
        const alsoNames = hit.map(a => (a.name ?? '').trim()).filter(n => n.length >= 3).map(nameRegex)
        const dropSeqs = stored.segments
          .filter(s => voices.has((s.speaker ?? '').trim().toLowerCase()) || voices.has((s.speaker_label ?? '').trim().toLowerCase()) || mentions(m, s.text, alsoNames))
          .map(s => s.seq)
        const clearTitle = mentions(m, stored.call.title, alsoNames)
        if (!dropSeqs.length && !hit.length && !clearTitle) continue
        const dropSet = new Set(dropSeqs)
        for (const sg of stored.segments) if (dropSet.has(sg.seq)) droppedTexts.push(sg.text)
        for (const a of hit) if (a.name) knownNames.push(a.name.trim())
        out.push({ op: 'rewrite_call', call: stored.call.uid, drop_seqs: dropSeqs, drop_attendees: [...new Set(hit.map(attendeeKey))], clear_title: clearTitle || undefined })
      }
      // Copies outside the calls: events that repeat a forgotten turn or name the person.
      const copies = [...new Set([...eventUidsQuoting(db, droppedTexts), ...eventUidsNaming(db, m, knownNames)])]
      if (copies.length) out.push({ op: 'delete', events: copies })
      return out
    }, [] as PurgeOp[])
    if (ops.length) plans.push({ file: ref, ops, preview: previewPurge(ref, ops) })
  }
  return plans
}

export function forgetPerson(workspace: string, input: ForgetPersonInput, opts: { dryRun?: boolean; requestedBy: string; db?: Database.Database }): PrivacyOutcome {
  toMemoryFileRef(workspace)
  const m = personMatcher(input)
  const plans = planForgetPerson(workspace, input)
  const what = [m.name ? 'a name' : '', m.email ? 'an email address' : ''].filter(Boolean).join(' and ')
  return runPlans(plans, { dryRun: !!opts.dryRun, reason: 'person_request', requestedBy: opts.requestedBy, summary: `forget a person (matched by ${what})`, db: opts.db })
}

// ── Forget a company ────────────────────────────────────────────────────────

export function planForgetCompany(workspace: string, companyRaw: unknown): FilePlan[] {
  const company = typeof companyRaw === 'string' ? companyRaw.trim().toLowerCase().replace(/^@/, '') : ''
  if (company.length < 2 || company.length > 253) throw new PurgeError('company_required', 'company (a name or an email domain) is required')
  const isDomain = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(company)
  const plans: FilePlan[] = []
  for (const kind of CALL_FILES) {
    const ref = fileRef(kind, workspace)
    const uids = withMemoryReader(ref, db => {
      const rows = db.prepare(
        `SELECT id, uid FROM calls WHERE lower(company) = ? OR lower(company_key) = ?
         ${isDomain ? `OR lower(attendees) LIKE ?` : ''}`,
      ).all(...(isDomain ? [company, company, `%@${company}"%`] : [company, company])) as Array<{ id: number; uid: string }>
      const ids = new Map(rows.map(r => [r.id, r.uid]))
      // a later recompany correction counts too
      for (const r of db.prepare(`SELECT l.call_id AS id, c.uid FROM call_links l JOIN calls c ON c.id = l.call_id WHERE l.action = 'recompany' AND lower(l.value) = ?`).all(company) as Array<{ id: number; uid: string }>) ids.set(r.id, r.uid)
      if (isDomain) {
        // exact domain match on an attendee address (the LIKE above is only a pre-filter)
        for (const [id] of [...ids]) {
          const stored = readStoredCall(db, id)
          const exact = (stored?.call.company ?? '').toLowerCase() === company || (stored?.call.company_key ?? '').toLowerCase() === company
            || (stored?.call.attendees ?? []).some(a => (a.email ?? '').toLowerCase().endsWith(`@${company}`))
          if (!exact) ids.delete(id)
        }
      }
      const texts = [...ids.keys()].flatMap(id => readStoredCall(db, id)?.segments.map(sg => sg.text) ?? [])
      return { calls: [...ids.values()], copies: eventUidsQuoting(db, texts) }
    }, { calls: [] as string[], copies: [] as string[] })
    if (uids.calls.length) {
      const ops: PurgeOp[] = [{ op: 'delete', calls: uids.calls, events: uids.copies }]
      plans.push({ file: ref, ops, preview: previewPurge(ref, ops) })
    }
  }
  return plans
}

export function forgetCompany(workspace: string, company: unknown, opts: { dryRun?: boolean; requestedBy: string; db?: Database.Database }): PrivacyOutcome {
  toMemoryFileRef(workspace)
  const plans = planForgetCompany(workspace, company)
  return runPlans(plans, { dryRun: !!opts.dryRun, reason: 'person_request', requestedBy: opts.requestedBy, summary: 'forget a company (whole calls)', db: opts.db })
}

// ── Forget my messages ──────────────────────────────────────────────────────

const CHAT_KINDS = MEMORY_EVENT_KIND_GROUPS.chat as readonly string[]
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function planForgetMyMessages(userId: number, opts: { bot?: unknown; before?: unknown } = {}): FilePlan[] {
  const ref = toMemoryFileRef({ kind: 'person', userId })
  const bot = typeof opts.bot === 'string' && opts.bot.trim() ? opts.bot.trim().toLowerCase() : null
  if (bot !== null && !SLUG_RE.test(bot)) throw new PurgeError('bad_bot', 'bot must be a bot slug')
  let before: string | null = null
  if (opts.before !== undefined && opts.before !== null && opts.before !== '') {
    const t = Date.parse(String(opts.before))
    if (Number.isNaN(t)) throw new PurgeError('bad_before', 'before must be a date')
    before = new Date(t).toISOString()
  }
  const uids = withMemoryReader(ref, db => {
    const where = [`kind IN (${CHAT_KINDS.map(() => '?').join(',')})`]
    const ps: unknown[] = [...CHAT_KINDS]
    if (bot) {
      where.push(`(chat_lane = ? OR chat_lane LIKE ? ESCAPE '\\')`)
      ps.push(`${userId}:${bot}`, `${userId}:${bot.replace(/[\\%_]/g, c => `\\${c}`)}:%`)
    }
    if (before) { where.push('occurred_at < ?'); ps.push(before) }
    return (db.prepare(`SELECT uid FROM events WHERE ${where.join(' AND ')} ORDER BY id`).all(...ps) as Array<{ uid: string }>).map(r => r.uid)
  }, [] as string[])
  if (!uids.length) return []
  const ops: PurgeOp[] = [{ op: 'delete', events: uids }]
  return [{ file: ref, ops, preview: previewPurge(ref, ops) }]
}

export function forgetMyMessages(userId: number, opts: { bot?: unknown; before?: unknown; dryRun?: boolean; db?: Database.Database }): PrivacyOutcome {
  const plans = planForgetMyMessages(userId, opts)
  return runPlans(plans, { dryRun: !!opts.dryRun, reason: 'person_request', requestedBy: `user:${userId}`, summary: 'forget my bot-chat messages', db: opts.db })
}

// ── Call visibility ─────────────────────────────────────────────────────────

/** "12" / "call 12" → workspace file; "r12" / "call r12" → restricted file. */
export function parseCallRef(raw: unknown): { file: CallFile; id: number } | null {
  const m = /^(?:call\s+)?(r?)(\d{1,15})$/i.exec(String(raw ?? '').trim())
  if (!m) return null
  const id = Number(m[2])
  return Number.isSafeInteger(id) && id > 0 ? { file: m[1] ? 'restricted' : 'workspace', id } : null
}

export interface VisibilityChange {
  uid: string
  from: string
  to: string
  ledger_id: number | null
}

/**
 * Move one call to the other file: append it there first, then purge it here. If the
 * purge fails, the copy just appended is purged again, so the call is never in neither
 * file and never left in both.
 */
export function changeCallVisibility(workspace: string, callRef: unknown, to: unknown, opts: { requestedBy: string; db?: Database.Database }): VisibilityChange {
  toMemoryFileRef(workspace)
  const parsed = parseCallRef(callRef)
  if (!parsed) throw new PurgeError('bad_call', 'call must be a call number, e.g. 42 or r42')
  if (to !== 'workspace' && to !== 'restricted') throw new PurgeError('bad_visibility', 'visibility must be workspace or restricted')
  const target = to as CallVisibility
  if (parsed.file === target) throw new PurgeError('same_visibility', `the call is already ${target}`, 409)
  const fromRef = fileRef(parsed.file, workspace)
  const toRef = fileRef(target, workspace)
  const found = withMemoryReader(fromRef, db => {
    const call = readStoredCall(db, parsed.id)
    // Moving to restricted: copies of its words in the workspace file (a worker's memory_read
    // result, a pasted quote) would still be readable there, so they go with it.
    const copies = call && target === 'restricted' ? eventUidsQuoting(db, call.segments.map(sg => sg.text)) : []
    return call ? { call, copies } : null
  }, null)
  if (!found) throw new PurgeError('not_found', 'No such call in this workspace\'s memory', 404)
  const stored = found.call
  const appended = appendCall(workspace, { ...stored.call, visibility: target })
  try {
    const r = executePurge({
      file: fromRef, reason: 'visibility_change', requestedBy: opts.requestedBy,
      ops: [{ op: 'delete', calls: [stored.call.uid], events: found.copies }], summary: `call moved to the ${target} file`,
    }, { db: opts.db })
    return {
      uid: stored.call.uid,
      from: `call ${CITE_PREFIX[parsed.file]}${parsed.id}`,
      to: `call ${CITE_PREFIX[target]}${appended.call_id}`,
      ledger_id: r.ledger_id,
    }
  } catch (err) {
    if (appended.inserted) {
      executePurge({
        file: toRef, reason: 'visibility_change', requestedBy: opts.requestedBy,
        ops: [{ op: 'delete', calls: [stored.call.uid] }], summary: 'rolled back a visibility change that failed',
      }, { db: opts.db })
    }
    throw err
  }
}

/**
 * Re-apply the workspace's `memory_call_visibility[:<ws>]:<type>` settings to calls already
 * stored: every call in the workspace file whose meeting type is now `restricted` moves to
 * the restricted file. It never loosens (a restricted call stays restricted).
 */
export function applyCallVisibilityPolicy(workspace: string, opts: { dryRun?: boolean; requestedBy: string; db?: Database.Database }): { dry_run: boolean; moved: VisibilityChange[]; would_move: number } {
  toMemoryFileRef(workspace)
  const main = opts.db ?? getDb()
  const restrictedTypes = (MEETING_TYPES as readonly MeetingType[]).filter(t => visibilityForType(main, workspace, t) === 'restricted')
  if (!restrictedTypes.length) return { dry_run: !!opts.dryRun, moved: [], would_move: 0 }
  const ids = withMemoryReader(fileRef('workspace', workspace), db =>
    (db.prepare(`SELECT id, meeting_type FROM calls ORDER BY id`).all() as Array<{ id: number; meeting_type: MeetingType }>)
      .map(r => ({ id: r.id, type: readStoredCall(db, r.id)?.call.meeting_type ?? r.meeting_type }))
      .filter(r => restrictedTypes.includes(r.type))
      .map(r => r.id), [] as number[])
  if (opts.dryRun) return { dry_run: true, moved: [], would_move: ids.length }
  const moved = ids.map(id => changeCallVisibility(workspace, String(id), 'restricted', { requestedBy: opts.requestedBy, db: main }))
  return { dry_run: false, moved, would_move: ids.length }
}

// ── Card moves ──────────────────────────────────────────────────────────────

/**
 * A card moved from one workspace to another (PUT /api/objectives/:id). Its history stays
 * in the file where it was written; the move itself is a `card.moved` event in BOTH files,
 * and new events go to the new file (ingest routes by the card's current workspace).
 * The two workspaces come from the server's own rows. Never throws; off with the log.
 */
export function recordCardMove(main: Database.Database, m: { cardId: number; from: string; to: string; by: string; at?: string }): boolean {
  try {
    if (!memoryLogEnabled(main)) return false
    if (!Number.isSafeInteger(m.cardId) || m.cardId <= 0 || m.from === m.to) return false
    toMemoryFileRef(m.from)
    toMemoryFileRef(m.to)
    const at = m.at ?? new Date().toISOString()
    const ev = (side: 'from' | 'to'): MemoryEventInput => ({
      uid: `card-moved:${m.cardId}:${at}:${side}`,
      occurred_at: at,
      kind: 'card.moved',
      actor_type: 'person',
      actor: m.by,
      card_id: m.cardId,
      title: `Card #${m.cardId} moved from workspace ${m.from} to ${m.to}`,
      raw_ref: `table:objectives#${m.cardId}`,
      meta: { from: m.from, to: m.to },
    })
    appendEvents(m.from, [ev('from')])
    appendEvents(m.to, [ev('to')])
    return true
  } catch (err) {
    console.warn('[memory-log] card move not recorded:', err instanceof Error ? err.message : err)
    return false
  }
}

/** Other workspaces this card's history lives in, from the `card.moved` events of one file. */
export function cardMoveWorkspaces(workspace: string, cardId: number): string[] {
  const out = new Set<string>()
  withMemoryReader(fileRef('workspace', workspace), db => {
    for (const r of db.prepare(`SELECT meta FROM events WHERE kind = 'card.moved' AND card_id = ?`).all(cardId) as Array<{ meta: string }>) {
      try {
        const meta = JSON.parse(r.meta) as { from?: unknown; to?: unknown }
        for (const w of [meta.from, meta.to]) if (typeof w === 'string' && w !== workspace) out.add(w)
      } catch { /* not JSON */ }
    }
  }, undefined)
  return [...out].filter(w => { try { toMemoryFileRef(w); return true } catch { return false } })
}

// ── Workspace merge ─────────────────────────────────────────────────────────

export interface MemoryMergeReport {
  from: string
  to: string
  apply: boolean
  files: Array<{ file: string; events: number; calls: number; copied_events?: number; copied_calls?: number; duplicate_calls?: number; purged?: number }>
}

interface RawEvent {
  id: number; uid: string; occurred_at: string; kind: string; actor_type: MemoryEventInput['actor_type']; actor: string | null
  card_id: number | null; session_id: string | null; chat_lane: string | null; call_id: number | null; decision_id: number | null
  title: string; body: string; raw_ref: string | null; meta: string; supersedes: number | null
}

/**
 * Fold `from`'s memory into `to`'s (scripts/workspace-merge.ts). Rows are appended to the
 * new files with new uids (`merge:<from>:<old uid>`) and `meta.from`; calls keep their uid
 * (a call already in `to` is not copied twice). Then the old files are purged whole with
 * reason `workspace_removed`. Dry run (default) only counts.
 */
export function mergeWorkspaceMemory(from: string, to: string, opts: { apply?: boolean; requestedBy: string; db?: Database.Database }): MemoryMergeReport {
  toMemoryFileRef(from)
  toMemoryFileRef(to)
  if (from === to) throw new PurgeError('same_workspace', 'from and to are the same workspace')
  const report: MemoryMergeReport = { from, to, apply: !!opts.apply, files: [] }
  for (const kind of CALL_FILES) {
    const src = fileRef(kind, from)
    if (!fs.existsSync(memoryFilePath(src))) continue
    const counts = withMemoryReader(src, db => ({
      events: (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind NOT IN ('call.recorded', 'call.linked', 'memory.purged')`).get() as { n: number }).n,
      calls: (db.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n,
    }), { events: 0, calls: 0 })
    const entry: MemoryMergeReport['files'][number] = { file: `${kind}:${from}`, ...counts }
    report.files.push(entry)
    if (!opts.apply) continue

    const callMap = new Map<number, number>()
    let copiedCalls = 0
    let dupCalls = 0
    const evMap = new Map<number, number>()
    let copiedEvents = 0
    withMemoryReader(src, db => {
      const target = fileRef(kind, to)
      for (const { id } of db.prepare('SELECT id FROM calls ORDER BY id').all() as Array<{ id: number }>) {
        const stored = readStoredCall(db, id)
        if (!stored) continue
        const r = appendCall(to, { ...stored.call, visibility: kind === 'restricted' ? 'restricted' : 'workspace' })
        callMap.set(id, r.call_id)
        if (r.inserted) copiedCalls++
        else dupCalls++
      }
      let batch: Array<{ oldId: number; ev: MemoryEventInput }> = []
      const flush = () => {
        if (!batch.length) return
        const res = appendEvents(target, batch.map(b => b.ev))
        res.forEach((r, i) => { evMap.set(batch[i].oldId, r.id); if (r.inserted) copiedEvents++ })
        batch = []
      }
      const rows = db.prepare(
        `SELECT id, uid, occurred_at, kind, actor_type, actor, card_id, session_id, chat_lane, call_id, decision_id, title, body, raw_ref, meta, supersedes
           FROM events WHERE kind NOT IN ('call.recorded', 'call.linked', 'memory.purged') ORDER BY id`,
      ).iterate() as IterableIterator<RawEvent>
      for (const e of rows) {
        if (e.supersedes !== null && !evMap.has(e.supersedes)) flush()
        let meta: Record<string, unknown> = {}
        try { meta = JSON.parse(e.meta) } catch { meta = {} }
        batch.push({
          oldId: e.id,
          ev: {
            uid: `merge:${from}:${e.uid}`.slice(0, 512),
            occurred_at: e.occurred_at,
            kind: e.kind as MemoryEventInput['kind'],
            actor_type: e.actor_type,
            actor: e.actor,
            card_id: e.card_id,
            session_id: e.session_id,
            chat_lane: e.chat_lane,
            call_id: e.call_id !== null ? callMap.get(e.call_id) ?? null : null,
            decision_id: e.decision_id,
            title: e.title,
            body: e.body,
            raw_ref: e.raw_ref,
            meta: { ...meta, from, from_uid: e.uid },
            supersedes: e.supersedes !== null ? evMap.get(e.supersedes) ?? null : null,
          },
        })
        if (batch.length >= 500) flush()
      }
      flush()
    }, undefined)
    const purged = executePurge({
      file: src, reason: 'workspace_removed', requestedBy: opts.requestedBy, ops: [{ op: 'everything' }],
      summary: `workspace merged into ${to}`,
    }, { db: opts.db })
    Object.assign(entry, { copied_events: copiedEvents, copied_calls: copiedCalls, duplicate_calls: dupCalls, purged: purged.rows_removed })
  }
  return report
}

export { total as purgeTotal }
