/**
 * Vault notes as derived, cited views over the event log (obj 902187,
 * docs/design/EVENT-LOG-MEMORY.md §10 "What changes for each note").
 *
 *   journal.md     The server adds one cited line per finished card, merged PR,
 *                  decided decision and linked call (a pointer: type + id, never
 *                  the call's words) of the bot's cards, each fact once. Lines the bot wrote
 *                  are never touched. A server line (it cites exactly one of
 *                  those events, stamped with that event's time) is rewritten
 *                  from the log on each rebuild, so a wrong wording heals itself.
 *   profile.md     Not generated (lasting rules are judgement); checked only
 *                  (cite-verify.ts).
 *
 * The derived open-loops.md block that used to sit here was removed with the
 * loops rebuild (obj 902226, docs/design/LOOPS.md §2.B): loops live in the
 * database with their own timeline, and the old files stay in the vault as
 * history, untouched.
 *
 * Deterministic: the same log, the same card list and the same `now` give the
 * same bytes. No model call. A line is only ever made of fields the log holds;
 * the one input from outside the log is WHICH cards the bot owns (the board's
 * ownership rule, `cardIdsOwnedByBot`), plus a card title used only as a label
 * when no event carries one.
 *
 * Writing (`rebuildBotNotes`) is off unless the bot is on
 * `settings.memory_derived_notes_bots` (no row = no bot). It writes only into
 * the bot's own folder inside the requested workspace's knowledge folder
 * (`findBotMemoryDir` + the same symlink-safe write as the journal roll-over),
 * runs the bot-memory scrubber first, and never changes where the vault lives.
 */
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { citeTimeText, formatCite, parseCites, stripCiteMarks, type CiteRef } from '../../../../shared/memory-cite.js'
import { openMemoryReader, toMemoryFileRef } from './store.js'
import { contentForKbWrite } from './bot-memory-redact.js'
import { withholdCallQuotes } from './transcript-guard.js'

// ── Settings ───────────────────────────────────────────────────────────────

/** Bots whose server journal lines are derived from the log (§13 step 5). No row = none. */
export const DERIVED_NOTES_SETTING = 'memory_derived_notes_bots'
/** Show `newer` / `missing` / `uncited` marks in the memory prompt blocks (§13 step 3). Off unless '1'. */
export const CITE_MARKS_SETTING = 'memory_cite_marks'

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/

function setting(db: Database.Database, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

export function derivedNotesBots(db: Database.Database): string[] {
  const v = (setting(db, DERIVED_NOTES_SETTING) ?? '').trim().toLowerCase()
  if (!v || v === '0' || v === 'off' || v === 'false') return []
  return v.split(',').map(s => s.trim()).filter(s => SLUG.test(s))
}

export function derivedNotesEnabledFor(slug: string, db: Database.Database): boolean {
  return derivedNotesBots(db).includes(String(slug ?? '').toLowerCase())
}

export function citeMarksEnabled(db: Database.Database): boolean {
  return (setting(db, CITE_MARKS_SETTING) ?? '').trim() === '1'
}

// ── Reading a card's history from the log ──────────────────────────────────

interface Ev {
  id: number; occurred_at: string; kind: string; title: string; card_id: number | null; decision_id: number | null; call_id: number | null; meta: Record<string, unknown>
}

function readCardEvents(db: Database.Database, cardIds: number[]): Map<number, Ev[]> {
  const out = new Map<number, Ev[]>()
  const ids = [...new Set(cardIds.filter(n => Number.isSafeInteger(n) && n > 0))]
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const rows = db.prepare(
      `SELECT id, occurred_at, kind, title, card_id, decision_id, call_id, meta FROM events
        WHERE card_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY occurred_at, id`,
    ).all(...chunk) as Array<Omit<Ev, 'meta'> & { meta: string }>
    for (const r of rows) {
      let meta: Record<string, unknown> = {}
      try {
        const m = JSON.parse(r.meta)
        if (m && typeof m === 'object' && !Array.isArray(m)) meta = m
      } catch { /* keep {} */ }
      const list = out.get(r.card_id!) ?? []
      list.push({ ...r, meta })
      out.set(r.card_id!, list)
    }
  }
  return out
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const int = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
const last = <T>(xs: T[], f: (x: T) => boolean): T | null => {
  for (let i = xs.length - 1; i >= 0; i--) if (f(xs[i])) return xs[i]
  return null
}

export interface PendingDecision { id: number; title: string; raised: Ev }

/** What the log says about one card. Every field comes from one of its events. */
export interface CardFromLog {
  id: number
  title: string | null
  status: string | null
  statusEvent: Ev | null
  opened: Ev | null
  pr: { number: number | null; state: string | null; event: Ev } | null
  verdict: { value: string; event: Ev } | null
  deleted: Ev | null
  pendingDecisions: PendingDecision[]
  /** A secret request or blocker raised AFTER the last status move (the log has no "cleared" row for either). */
  needsSecret: Ev | null
  blocker: Ev | null
  newest: Ev
}

const DECISION_CLOSED = new Set(['decision.decided', 'decision.applied', 'decision.withdrawn'])

export function cardFromLog(id: number, evs: Ev[]): CardFromLog | null {
  if (!evs.length) return null
  const statusEv = last(evs, e => e.kind === 'card.status' && !!str(e.meta.to)) ?? last(evs, e => e.kind === 'card.created' && !!str(e.meta.to))
  const titled = last(evs, e => !!(str(e.meta.title_snapshot) ?? str(e.meta.title)))
  const prEv = last(evs, e => e.kind === 'card.pr')
  const verdictEv = last(evs, e => e.kind === 'card.verdict' && !!str(e.meta.to))
  const after = (e: Ev | null) => (x: Ev) => !e || x.occurred_at > e.occurred_at || (x.occurred_at === e.occurred_at && x.id > e.id)
  const sinceStatus = evs.filter(after(statusEv))
  const pending: PendingDecision[] = []
  for (const e of evs) {
    if (e.kind !== 'decision.raised' || !e.decision_id) continue
    const closed = evs.some(x => x.decision_id === e.decision_id && DECISION_CLOSED.has(x.kind) && after(e)(x))
    if (!closed) pending.push({ id: e.decision_id, title: e.title, raised: e })
  }
  const secretAsk = last(sinceStatus, e => e.kind === 'card.needs_secret')
  const secretFilled = secretAsk ? sinceStatus.some(x => x.kind === 'secret.filled' && after(secretAsk)(x)) : false
  return {
    id,
    title: titled ? (str(titled.meta.title_snapshot) ?? str(titled.meta.title)) : null,
    status: statusEv ? str(statusEv.meta.to) : null,
    statusEvent: statusEv,
    opened: evs.find(e => e.kind === 'card.created') ?? null,
    pr: prEv ? { number: int(prEv.meta.pr_number), state: str(prEv.meta.to), event: prEv } : null,
    verdict: verdictEv ? { value: str(verdictEv.meta.to)!, event: verdictEv } : null,
    deleted: last(evs, e => e.kind === 'card.deleted'),
    pendingDecisions: pending,
    needsSecret: secretAsk && !secretFilled ? secretAsk : null,
    blocker: last(sinceStatus, e => e.kind === 'card.blocked'),
    newest: evs[evs.length - 1],
  }
}

function clean(s: string): string {
  return stripCiteMarks(s).replace(/\[src:[^\]]*\]/g, '').replace(/[\r\n]+/g, ' ').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
}

// ── Journal ────────────────────────────────────────────────────────────────

export interface DerivedJournalLine {
  eventId: number
  at: string
  card: number | null
  line: string
}

/** The meeting type of each call, read from the call row (never its title, company or segments). */
function callTypes(db: Database.Database, ids: number[]): Map<number, string> {
  const out = new Map<number, string>()
  const uniq = [...new Set(ids)]
  for (let i = 0; i < uniq.length; i += 500) {
    const chunk = uniq.slice(i, i + 500)
    const rows = db.prepare(`SELECT id, meeting_type FROM calls WHERE id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as Array<{ id: number; meeting_type: string | null }>
    for (const r of rows) out.set(r.id, str(r.meeting_type) ?? 'unknown')
  }
  return out
}

/**
 * The journal text for one event, or null when the event is not journal-worthy.
 * A call is a POINTER only (§12): its meeting type and id, never its title,
 * company, attendees or a word of the transcript, so a client or prospect call
 * cannot spill into a shared note. The call row itself stays in the log.
 */
function journalEvent(e: Ev, title: string | null, calls: Map<number, string>): string | null {
  const t = title ? ` ${title}` : ''
  if (e.kind === 'card.status') {
    const to = str(e.meta.to)
    if (to === 'done') return `#${e.card_id}${t} done`
    if (to === 'cancelled') return `#${e.card_id}${t} cancelled`
    return null
  }
  if (e.kind === 'card.pr' && str(e.meta.to)?.toLowerCase() === 'merged') {
    const n = int(e.meta.pr_number)
    return `PR ${n ?? '(number unknown)'} merged for #${e.card_id}${t}`
  }
  if (e.kind === 'decision.decided' && e.decision_id) {
    // The decisions ingester writes `chosen_label` / `chosen`; `choice` / `option` are older shapes.
    const choice = str(e.meta.chosen_label) ?? str(e.meta.chosen) ?? str(e.meta.choice) ?? str(e.meta.option)
    return `decision ${e.decision_id} on #${e.card_id} decided${choice ? `: ${clean(choice)}` : ''}${e.title ? ` (${clean(e.title)})` : ''}`
  }
  if (e.kind === 'call.linked' && e.call_id) {
    const type = calls.get(e.call_id)
    if (!type) return null // the call row is not in this file: say nothing
    return `${type} call ${e.call_id} linked to #${e.card_id}${t}`
  }
  return null
}

/**
 * The fact a journal-worthy event states, for dedupe: a PR merged, a decision
 * decided with one choice, a call linked. A status is handled by its RUN
 * instead (deriveJournalLines): consecutive status events with the same `to`.
 */
function factKey(e: Ev): string {
  if (e.kind === 'card.pr') return `pr:merged:${int(e.meta.pr_number) ?? 'unknown'}`
  if (e.kind === 'decision.decided') return `decision:${e.decision_id}:${str(e.meta.chosen) ?? str(e.meta.choice) ?? str(e.meta.option) ?? ''}`
  if (e.kind === 'call.linked') return `call:${e.call_id}`
  return `event:${e.id}`
}

export interface JournalWindow {
  /** Only lines for events after this one (the sync cursor). Earlier events still count for dedupe. */
  afterEventId?: number
  /** Only lines for events up to and including this one (the end of the scanned batch). */
  throughEventId?: number
  /** Only lines for events from this time on. */
  since?: string
  titles?: Record<number, string>
}

/**
 * One cited journal line per finished card, merged PR, decided decision and
 * linked call of these cards, newest first, with each fact said ONCE. Two events
 * state the same fact when they are the same status run (consecutive status
 * events with the same `to`: a card reopened and finished again is a new run),
 * the same PR merged, the same decision choice or the same call linked; the
 * line goes to the event the log stored FIRST (lowest id). That choice does not
 * depend on when the pass runs, so an incremental pass and a full rebuild give
 * the same lines even when a late, older event (a backfill) arrives after the
 * first one was written. Each card's whole history is read for this; only lines
 * for events inside the window are returned.
 */
export function deriveJournalLines(workspace: string, cardIds: number[], opts: JournalWindow = {}): DerivedJournalLine[] {
  const db = openMemoryReader(toMemoryFileRef(workspace))
  if (!db) return []
  try {
    const out: DerivedJournalLine[] = []
    const byCard = readCardEvents(db, cardIds)
    const callIds: number[] = []
    for (const evs of byCard.values()) for (const e of evs) if (e.kind === 'call.linked' && e.call_id) callIds.push(e.call_id)
    const calls = callTypes(db, callIds)
    for (const [card, evs] of byCard) {
      const c = cardFromLog(card, evs)
      const title = clean(c?.title ?? opts.titles?.[card] ?? '') || null
      const facts = new Map<string, { e: Ev; what: string }>()
      let run = 0
      let lastStatus: string | null = null
      for (const e of evs) {
        if (e.kind === 'card.status' || e.kind === 'card.created') {
          const to = str(e.meta.to)
          if (to && to !== lastStatus) { run++; lastStatus = to }
        }
        const what = journalEvent(e, title, calls)
        if (!what) continue
        const key = e.kind === 'card.status' ? `status:${run}` : factKey(e)
        const cur = facts.get(key)
        if (!cur || e.id < cur.e.id) facts.set(key, { e, what })
      }
      for (const { e, what } of facts.values()) {
        if (opts.afterEventId !== undefined && e.id <= opts.afterEventId) continue
        if (opts.throughEventId !== undefined && e.id > opts.throughEventId) continue
        if (opts.since && e.occurred_at < opts.since) continue
        const refs: CiteRef[] = [{ kind: 'card', id: card }]
        if (e.kind === 'decision.decided' && e.decision_id) refs.push({ kind: 'decision', id: e.decision_id })
        if (e.kind === 'call.linked' && e.call_id) refs.push({ kind: 'call', file: 'workspace', id: e.call_id, offset_ms: null })
        refs.push({ kind: 'event', file: 'workspace', id: e.id })
        out.push({ eventId: e.id, at: e.occurred_at, card, line: `- ${citeTimeText(e.occurred_at)}: ${what}. ${formatCite(refs, e.occurred_at)}` })
      }
    }
    return out.sort((a, b) => (a.at === b.at ? b.eventId - a.eventId : a.at < b.at ? 1 : -1))
  } finally {
    db.close()
  }
}

/** The workspace event ids a text cites (`ev 12`, not `ev r12` / `ev p12`). */
export function citedEventIds(text: string): Set<number> {
  const ids = new Set<number>()
  for (const c of parseCites(text)) for (const r of c.refs) if (r.kind === 'event' && r.file === 'workspace') ids.add(r.id)
  return ids
}

export interface JournalMerge { text: string; added: number; updated: number }

const ENTRY = /^[-*]\s+(?:\*\*|__)?(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/

/**
 * Merge server lines into a journal. A line the server wrote before (it cites
 * exactly one of `lines`' events and starts with that event's own time) is
 * replaced by the fresh text; a new event is inserted in date order (newest first); a line that
 * already sits in an archive (`archivedIds`) is not added again; every other
 * line is left exactly as it is.
 */
export function mergeJournal(existing: string | null | undefined, lines: DerivedJournalLine[], opts: { botName: string; archivedIds?: Set<number> }): JournalMerge {
  const old = String(existing ?? '').replace(/\r\n/g, '\n')
  const fileLines = old ? old.replace(/\n+$/, '').split('\n') : [`# ${clean(opts.botName) || 'bot'} journal`, '']
  const byEvent = new Map(lines.map(l => [l.eventId, l]))
  const done = new Set<number>()
  let updated = 0
  for (let i = 0; i < fileLines.length; i++) {
    if (!ENTRY.test(fileLines[i])) continue
    const ids = [...citedEventIds(fileLines[i])]
    const own = ids.length === 1 ? byEvent.get(ids[0]) : undefined
    // Only a line that cites exactly one server event, stamped with that event's own time, is the
    // server's line (the same entry); any other line citing it is the bot's and is left alone.
    if (!own || !fileLines[i].startsWith(`- ${citeTimeText(own.at)}: `)) {
      for (const id of ids) if (byEvent.has(id)) done.add(id)
      continue
    }
    done.add(own.eventId)
    if (fileLines[i] !== own.line) {
      fileLines[i] = own.line
      updated++
    }
  }
  const fresh = lines.filter(l => !done.has(l.eventId) && !opts.archivedIds?.has(l.eventId))
  // Oldest first, so each insert lands above the entries it is newer than.
  for (const l of [...fresh].reverse()) {
    const key = l.at.slice(0, 16).replace('T', ' ')
    let at = fileLines.findIndex(x => {
      const m = ENTRY.exec(x)
      return !!m && `${m[1]} ${m[2] ?? '00:00'}` <= key
    })
    if (at < 0) {
      // Older than every entry: after the last entry (or after the head when there is none).
      const lastEntry = fileLines.reduce((acc, x, i) => (ENTRY.test(x) ? i : acc), -1)
      if (lastEntry >= 0) at = lastEntry + 1
      else {
        if (fileLines[fileLines.length - 1] !== '') fileLines.push('')
        at = fileLines.length
      }
    }
    fileLines.splice(at, 0, l.line)
  }
  return { text: `${fileLines.join('\n')}\n`, added: fresh.length, updated }
}

// ── Rebuild (writes) ───────────────────────────────────────────────────────

export interface BotNotesDir { rel: string; abs: string; workspace: string | null }

export interface RebuildInput {
  slug: string
  workspace: string
  botName: string
  cardIds: number[]
  titles?: Record<number, string>
  /** The bot's folder (`findBotMemoryDir`); must sit in `workspace`'s folder. */
  dir: BotNotesDir | null
  kbRoot: string
  db: Database.Database
  now?: Date
  /** Only compute; write nothing. Allowed for any bot. */
  dryRun?: boolean
  /** Journal lines from this time on (default: everything in the log). */
  since?: string
  /**
   * The nightly pointer pass (consolidate.ts): journal lines only for `cards`' events in
   * (afterEventId, throughEventId]. Absent = full rebuild.
   */
  incremental?: { cards: number[]; afterEventId: number; throughEventId: number }
  /** Seams for the shared write helpers (bot-memory.ts). */
  safeToWrite: (abs: string, root: string) => boolean
  writeAtomic: (abs: string, content: string) => void
  noteChanged?: (...abs: string[]) => void
}

export type RebuildResult =
  | {
      ok: true
      dryRun: boolean
      journal: { rel: string; changed: boolean; text: string; added: number; updated: number }
      /** Lines replaced because they repeated a client / prospect call (obj 902185, transcript-guard.ts). */
      withheld: number
    }
  | { ok: false; reason: 'off' | 'no_dir' | 'wrong_workspace' | 'unsafe_path' | 'not_redactable' }

function readIfFile(abs: string): string | null {
  try {
    const st = fs.lstatSync(abs)
    if (!st.isFile()) return null
    return fs.readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

function archivedEventIds(dirAbs: string): Set<number> {
  const ids = new Set<number>()
  const arch = path.join(dirAbs, 'journal-archive')
  let names: string[] = []
  try { names = fs.readdirSync(arch).filter(n => /^\d{4}-\d{2}\.md$/.test(n)) } catch { return ids }
  for (const n of names) for (const id of citedEventIds(readIfFile(path.join(arch, n)) ?? '')) ids.add(id)
  return ids
}

/**
 * Regenerate the server lines of a bot's journal.md from the log. Writes only
 * when the bot is on `memory_derived_notes_bots` and `dryRun` is not set.
 */
export function rebuildBotNotes(input: RebuildInput): RebuildResult {
  toMemoryFileRef(input.workspace)
  if (!input.dryRun && !derivedNotesEnabledFor(input.slug, input.db)) return { ok: false, reason: 'off' }
  const dir = input.dir
  if (!dir) return { ok: false, reason: 'no_dir' }
  if (dir.workspace !== input.workspace) return { ok: false, reason: 'wrong_workspace' }
  const root = path.resolve(input.kbRoot)
  const journalAbs = path.join(dir.abs, 'journal.md')
  if (!input.safeToWrite(journalAbs, root)) return { ok: false, reason: 'unsafe_path' }

  const inc = input.incremental
  const oldJournal = readIfFile(journalAbs)
  const journalLines = inc
    ? (inc.cards.length ? deriveJournalLines(input.workspace, inc.cards, { afterEventId: inc.afterEventId, throughEventId: inc.throughEventId, titles: input.titles }) : [])
    : deriveJournalLines(input.workspace, input.cardIds, { since: input.since, titles: input.titles })
  const j = mergeJournal(oldJournal, journalLines, { botName: input.botName, archivedIds: archivedEventIds(dir.abs) })

  let journalOut = j.text
  try {
    journalOut = contentForKbWrite(`${dir.rel}/journal.md`, j.text).text
  } catch {
    return { ok: false, reason: 'not_redactable' }
  }
  // §12: a vault note points at a client / prospect call, it never repeats its words.
  const journalGuard = withholdCallQuotes(input.workspace, journalOut)
  journalOut = journalGuard.text
  const journalChanged = (j.added > 0 || j.updated > 0) && journalOut !== oldJournal
  if (!input.dryRun && journalChanged) {
    input.writeAtomic(journalAbs, journalOut)
    input.noteChanged?.(journalAbs)
  }
  return {
    ok: true,
    dryRun: !!input.dryRun,
    journal: { rel: `${dir.rel}/journal.md`, changed: journalChanged, text: journalOut, added: j.added, updated: j.updated },
    withheld: journalGuard.withheld,
  }
}
