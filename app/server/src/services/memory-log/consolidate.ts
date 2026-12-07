/**
 * The nightly pointer pass over the event log (obj 902188,
 * docs/design/EVENT-LOG-MEMORY.md §11 "Nightly consolidation becomes pointer
 * updates").
 *
 * The old way to keep the knowledge base current is a model session that reads a
 * folder and re-summarizes it every night. This pass replaces that for the
 * bot memory notes with deterministic pointer updates. No model call.
 *
 *   1. Catch the index up (`refreshIndex`, obj 902186) so the day digest exists,
 *      only when `memory_index_enabled` is on.
 *   2. For each bot on `memory_derived_notes_bots` (the switch obj 902187 already
 *      uses for writes), read ONLY the events of its workspace's memory file
 *      after the bot's cursor (`memory_sync_cursors.through_event_id`).
 *   3. Journal: add one cited line per new finished card, merged PR, decided
 *      decision and linked call of the bot's cards in that window. A fact the
 *      log already stated (same status run, same PR, same decision choice, same
 *      call) is not written twice (`deriveJournalLines`), and a line that is
 *      already in the journal or its archive is not added again (`mergeJournal`).
 *   4. Move the cursor to the last event read, only after the writes succeeded.
 *
 * (A derived open-loops block used to be rebuilt here too. It was removed with
 * the loops rebuild, obj 902226 / docs/design/LOOPS.md §2.B; the cursor's
 * `next_stale_at` column is left in the table and is now always NULL.)
 *
 * A full rebuild (`mode: 'rebuild'`, CLI `--rebuild`) is the explicit recovery
 * path: it rebuilds the journal's server lines from the whole log, heals reworded server lines,
 * and resets the cursor. The pass also falls back to it when a bot has no
 * cursor yet (`first_run`) or the log is shorter than the cursor
 * (`log_behind_cursor`, a restored or purged file). It is never the nightly
 * default.
 *
 * Privacy (§12): only the WORKSPACE file is read (never a restricted or person
 * file), and a call is written as a pointer (its meeting type and id), never its
 * title, company, attendees or transcript.
 *
 * Off by default: the nightly timer does nothing unless
 * `settings.memory_consolidate_enabled = '1'` (env CC_MEMORY_CONSOLIDATE_ENABLED
 * wins), and writes happen only for bots on `memory_derived_notes_bots`. It never
 * changes where the knowledge base lives, never starts, stops or edits a routine
 * (`inventoryResummarizingRoutines` only READS the routines table), and step 5
 * of §11 (a capped model re-check of stale lines) is a follow-up.
 */
import type Database from 'better-sqlite3'
import crypto from 'node:crypto'
import { getDb } from '../../db/index.js'
import { knowledgeBaseRoot } from '../../lib/knowledge-base-root.js'
import { noteKbChanged } from '../kb-semantic/service.js'
import { installedChatBots, type ChatBotRef } from '../bots/card-owner.js'
import { findBotMemoryDir, safeToWrite, writeAtomic } from '../agent-chat/bot-memory.js'
import { openMemoryReader, toMemoryFileRef } from './store.js'
import { derivedNotesBots, derivedNotesEnabledFor, rebuildBotNotes } from './derived-notes.js'
import { botNoteInputs, type BotNoteInputs } from './rebuild-notes.js'
import { memoryIndexEnabled, refreshIndex, type IndexRunResult } from './index-layer.js'

// ── Settings ───────────────────────────────────────────────────────────────

export const CONSOLIDATE_SETTING = 'memory_consolidate_enabled'
export const CONSOLIDATE_HOUR_SETTING = 'memory_consolidate_hour'
/** UTC hour from which the nightly pass may run (after the day digest's day is over). */
export const DEFAULT_CONSOLIDATE_HOUR = 3
/** Events read per batch; a pass keeps reading until caught up, at most MAX_BATCHES_PER_RUN batches per bot. */
export const SYNC_BATCH = 5_000
export const MAX_BATCHES_PER_RUN = 20

function setting(db: Database.Database, key: string): string | null {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return r?.value ?? null
  } catch {
    return null
  }
}

/** Off unless `settings.memory_consolidate_enabled = '1'`; env `CC_MEMORY_CONSOLIDATE_ENABLED` wins. Read at point of use. */
export function consolidateEnabled(db: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = (env.CC_MEMORY_CONSOLIDATE_ENABLED ?? '').trim()
  if (e === '0') return false
  if (e === '1') return true
  return (setting(db, CONSOLIDATE_SETTING) ?? '').trim() === '1'
}

export function consolidateHour(db: Database.Database): number {
  const n = Number(setting(db, CONSOLIDATE_HOUR_SETTING))
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : DEFAULT_CONSOLIDATE_HOUR
}

// ── Cursor ─────────────────────────────────────────────────────────────────

export interface SyncCursor {
  workspace: string
  bot: string
  through_event_id: number
  inputs_hash: string | null
  next_stale_at: string | null
  last_mode: string | null
  last_reason: string | null
  last_events_read: number
  last_run_at: string | null
  last_ok_at: string | null
  last_error: string | null
}

export function readSyncCursor(db: Database.Database, workspace: string, bot: string): SyncCursor | null {
  return (db.prepare('SELECT * FROM memory_sync_cursors WHERE workspace = ? AND bot = ?').get(workspace, bot) as SyncCursor | undefined) ?? null
}

function saveCursor(db: Database.Database, c: Omit<SyncCursor, 'last_error' | 'last_ok_at'>, at: string): void {
  db.prepare(
    `INSERT INTO memory_sync_cursors (workspace, bot, through_event_id, inputs_hash, next_stale_at, last_mode, last_reason, last_events_read, last_run_at, last_ok_at, last_error)
     VALUES (@workspace, @bot, @through_event_id, @inputs_hash, @next_stale_at, @last_mode, @last_reason, @last_events_read, @at, @at, NULL)
     ON CONFLICT(workspace, bot) DO UPDATE SET
       through_event_id = excluded.through_event_id, inputs_hash = excluded.inputs_hash, next_stale_at = excluded.next_stale_at,
       last_mode = excluded.last_mode, last_reason = excluded.last_reason, last_events_read = excluded.last_events_read,
       last_run_at = excluded.last_run_at, last_ok_at = excluded.last_ok_at, last_error = NULL`,
  ).run({ ...c, at })
}

/** A failed run leaves the cursor where it was (the next run redoes the window) and says why. */
function saveFailure(db: Database.Database, workspace: string, bot: string, error: string, at: string): void {
  db.prepare(
    `INSERT INTO memory_sync_cursors (workspace, bot, last_run_at, last_error) VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace, bot) DO UPDATE SET last_run_at = excluded.last_run_at, last_error = excluded.last_error`,
  ).run(workspace, bot, at, error.slice(0, 500))
}

/** The board inputs a derived note depends on (the bot's cards and their labels). Null on a cursor = first run. */
export function inputsHash(i: BotNoteInputs): string {
  const titles = [...Object.entries(i.titles)].sort(([a], [b]) => Number(a) - Number(b))
  const body = JSON.stringify({ cards: [...i.cardIds].sort((a, b) => a - b), titles, bot: i.botName })
  return crypto.createHash('sha256').update(body).digest('hex')
}

// ── One bot ────────────────────────────────────────────────────────────────

export type SyncMode = 'incremental' | 'rebuild'

export interface BotSyncOptions {
  db?: Database.Database
  kbRoot?: string
  /** Installed chat bots (tests); default: the agent files on this install. */
  chatBots?: ChatBotRef[]
  /** Only this workspace (the bot's folder must be in it). Default: wherever the bot's folder is. */
  workspace?: string
  mode?: SyncMode
  /** Compute and report; write nothing and leave the cursor. Allowed for any bot. */
  dryRun?: boolean
  now?: Date
  batch?: number
}

export interface BotSyncResult {
  bot: string
  workspace: string | null
  mode: SyncMode | 'skipped'
  /** Why: a skip reason, or why a run became a rebuild (requested, first_run, log_behind_cursor). */
  reason: string | null
  dry_run: boolean
  /** Rows read from the events table after the cursor (a rebuild reads every event of the bot's cards). */
  events_read: number
  cards_touched: number
  journal_added: number
  journal_updated: number
  from_event_id: number
  through_event_id: number
  /** More events after this batch: call again. */
  more: boolean
  error?: string
}

const iso = (d: Date) => d.toISOString()

/**
 * Bring the server lines of one bot's journal.md up to date with the log, from
 * its cursor. One batch of at most `batch` events; `more: true` = call again.
 */
export function syncBotNotes(slugRaw: string, opts: BotSyncOptions = {}): BotSyncResult {
  const slug = String(slugRaw ?? '').toLowerCase()
  const db = opts.db ?? getDb()
  const kbRoot = opts.kbRoot ?? knowledgeBaseRoot()
  const now = opts.now ?? new Date()
  const dryRun = !!opts.dryRun
  const batch = opts.batch && opts.batch > 0 ? Math.floor(opts.batch) : SYNC_BATCH
  const base: BotSyncResult = {
    bot: slug, workspace: opts.workspace ?? null, mode: 'skipped', reason: null, dry_run: dryRun, events_read: 0, cards_touched: 0,
    journal_added: 0, journal_updated: 0, from_event_id: 0, through_event_id: 0, more: false,
  }
  const skip = (reason: string, extra: Partial<BotSyncResult> = {}): BotSyncResult => ({ ...base, ...extra, reason })

  if (!dryRun && !derivedNotesEnabledFor(slug, db)) return skip('off')
  const dir = findBotMemoryDir(slug, kbRoot, opts.workspace)
  if (!dir) return skip('no_dir')
  // A root-level bots/<slug>/ folder has no workspace, so no log to read.
  if (!dir.workspace) return skip('no_workspace')
  const workspace = dir.workspace
  if (opts.workspace && opts.workspace !== workspace) return skip('wrong_workspace', { workspace })
  base.workspace = workspace

  const reader = openMemoryReader(toMemoryFileRef(workspace))
  if (!reader) return skip('no_log')
  let maxId = 0
  let newRows: Array<{ id: number; card_id: number | null }> = []
  const cursor = readSyncCursor(db, workspace, slug)
  let mode: SyncMode = opts.mode ?? 'incremental'
  let reason: string | null = mode === 'rebuild' ? 'requested' : null
  if (mode === 'incremental' && (!cursor || cursor.inputs_hash === null)) { mode = 'rebuild'; reason = 'first_run' }
  try {
    maxId = (reader.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get() as { m: number }).m
    if (mode === 'incremental' && cursor && cursor.through_event_id > maxId) { mode = 'rebuild'; reason = 'log_behind_cursor' }
    if (mode === 'incremental' && cursor) {
      // The incremental read: only rows after the cursor, ids and cards only.
      newRows = reader.prepare('SELECT id, card_id FROM events WHERE id > ? ORDER BY id LIMIT ?').all(cursor.through_event_id, batch) as typeof newRows
    }
  } finally {
    reader.close()
  }

  const inputs = botNoteInputs(slug, workspace, db, opts.chatBots ?? installedChatBots())
  const hash = inputsHash(inputs)
  const from = mode === 'incremental' ? cursor!.through_event_id : 0
  const through = mode === 'incremental' ? (newRows.length ? newRows[newRows.length - 1].id : from) : maxId
  const owned = new Set(inputs.cardIds)
  const touched = [...new Set(newRows.map(r => r.card_id).filter((c): c is number => c !== null && owned.has(c)))].sort((a, b) => a - b)

  try {
    const r = rebuildBotNotes({
      ...inputs,
      workspace,
      dir,
      kbRoot,
      db,
      now,
      dryRun,
      ...(mode === 'incremental' ? { incremental: { cards: touched, afterEventId: from, throughEventId: through } } : {}),
      safeToWrite,
      writeAtomic,
      noteChanged: noteKbChanged,
    })
    if (!r.ok) {
      if (!dryRun) saveFailure(db, workspace, slug, `not written: ${r.reason}`, iso(now))
      return skip(r.reason, { mode, error: r.reason })
    }
    const result: BotSyncResult = {
      ...base, mode, reason, events_read: mode === 'incremental' ? newRows.length : maxId === 0 ? 0 : countEvents(workspace, inputs.cardIds),
      cards_touched: mode === 'incremental' ? touched.length : inputs.cardIds.length,
      journal_added: r.journal.added, journal_updated: r.journal.updated,
      from_event_id: from, through_event_id: through, more: mode === 'incremental' && newRows.length === batch,
    }
    if (!dryRun) {
      saveCursor(db, {
        workspace, bot: slug, through_event_id: through, inputs_hash: hash,
        next_stale_at: null,
        last_mode: mode, last_reason: reason, last_events_read: result.events_read,
        last_run_at: iso(now),
      }, iso(now))
    }
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!dryRun) saveFailure(db, workspace, slug, msg, iso(now))
    return { ...base, mode, reason, error: msg }
  }
}

/** Events of these cards in the workspace file (what a rebuild reads). */
function countEvents(workspace: string, cardIds: number[]): number {
  const db = openMemoryReader(toMemoryFileRef(workspace))
  if (!db) return 0
  try {
    let n = 0
    for (let i = 0; i < cardIds.length; i += 500) {
      const chunk = cardIds.slice(i, i + 500)
      if (!chunk.length) continue
      n += (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE card_id IN (${chunk.map(() => '?').join(', ')})`).get(...chunk) as { n: number }).n
    }
    return n
  } finally {
    db.close()
  }
}

// ── Every bot ──────────────────────────────────────────────────────────────

export interface ConsolidateOptions extends Omit<BotSyncOptions, 'workspace'> {
  /** Default: every bot on `memory_derived_notes_bots`. */
  bots?: string[]
  workspace?: string
  /** Skip the index catch-up (tests). */
  skipIndex?: boolean
}

export interface ConsolidateResult {
  mode: SyncMode
  dry_run: boolean
  bots: BotSyncResult[]
  index: IndexRunResult[]
  ok: boolean
}

/**
 * One pass for every bot: each bot runs batch after batch until it is caught up
 * (at most MAX_BATCHES_PER_RUN). A failure in one bot never stops the others.
 */
export function runConsolidation(opts: ConsolidateOptions = {}): ConsolidateResult {
  const db = opts.db ?? getDb()
  const mode = opts.mode ?? 'incremental'
  const bots = opts.bots?.length ? opts.bots.map(b => b.toLowerCase()) : derivedNotesBots(db)
  const results: BotSyncResult[] = []
  const workspaces = new Set<string>()
  for (const bot of bots) {
    for (let i = 0; i < (mode === 'rebuild' ? 1 : MAX_BATCHES_PER_RUN); i++) {
      // A rebuild is one call; after it, the cursor is at the end of the log.
      const r = syncBotNotes(bot, { ...opts, db, mode: i === 0 ? mode : 'incremental' })
      results.push(r)
      if (r.workspace && r.mode !== 'skipped') workspaces.add(r.workspace)
      if (!r.more || r.error || r.dry_run) break
    }
  }
  // §11 step 1: the day digest. The index layer writes it; only catch it up when the index is on.
  const index: IndexRunResult[] = []
  if (!opts.skipIndex && !opts.dryRun && memoryIndexEnabled()) {
    for (const ws of [...workspaces].sort()) {
      try {
        for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
          const r = refreshIndex(ws)
          index.push(r)
          if (!r.more) break
        }
      } catch (err) {
        console.warn(`[memory-sync] index catch-up failed for ${ws}:`, err instanceof Error ? err.message : err)
      }
    }
  }
  return { mode, dry_run: !!opts.dryRun, bots: results, index, ok: results.every(r => !r.error) }
}

// ── Inventory of the old re-summarizing routines (read only) ───────────────

const RESUMMARIZE_RE = /knowledge[\s_-]*sync|kb[\s_-]*sync|vault[\s_-]*(?:sync|refresh|consolidat)|consolidat\w*|re-?summari[sz]\w*|summari[sz]e\s+(?:the\s+)?(?:whole\s+|entire\s+)?(?:vault|knowledge|folder|workspace)|nightly\s+(?:memory|knowledge|notes)|second-brain|daily[\s_-]*retro|granola[\s_-]*(?:content|intake)/gi

export interface RoutineInventoryRow {
  id: number
  name: string
  enabled: boolean
  kind: string
  cron_expr: string
  /** The words that matched (never the template text itself, which may hold anything). */
  matched: string[]
}

/**
 * The routines on THIS install that look like they re-summarize knowledge into
 * the vault, for the owner's "pause the old ones" decision (§11, §15 item 4).
 * READ ONLY: it never enables, disables, reschedules or edits a routine.
 */
export function inventoryResummarizingRoutines(db: Database.Database = getDb()): RoutineInventoryRow[] {
  let rows: Array<{ id: number; name: string; enabled: number; kind: string | null; cron_expr: string; objective_template: string | null; script_command: string | null }> = []
  try {
    rows = db.prepare('SELECT id, name, enabled, kind, cron_expr, objective_template, script_command FROM routines ORDER BY id').all() as typeof rows
  } catch {
    return []
  }
  const out: RoutineInventoryRow[] = []
  for (const r of rows) {
    const text = [r.name, r.objective_template ?? '', r.script_command ?? ''].join('\n')
    const matched = [...new Set([...text.matchAll(RESUMMARIZE_RE)].map(m => m[0].toLowerCase().replace(/\s+/g, ' ')))]
    if (matched.length) out.push({ id: r.id, name: r.name, enabled: r.enabled === 1, kind: r.kind ?? 'ai', cron_expr: r.cron_expr, matched })
  }
  return out
}

// ── Nightly timer (host only) ──────────────────────────────────────────────

export const CONSOLIDATE_TICK_MS = 10 * 60_000

/**
 * Claim tonight's run: at most one completed nightly row per UTC day, so a
 * restart or a second instance never runs a completed night twice, while an
 * unfinished (`finished_at IS NULL`) row left behind by a crash or failed
 * attempt is reclaimed and retried cleanly. Null = not due or already done.
 */
export function claimNightlyRun(db: Database.Database, now: Date = new Date()): number | null {
  if (!consolidateEnabled(db)) return null
  if (now.getUTCHours() < consolidateHour(db)) return null
  const day = iso(now).slice(0, 10)
  const startedAt = iso(now)
  return db.transaction((): number | null => {
    const r = db.prepare(
      `INSERT INTO memory_sync_runs (trigger, mode, day, started_at) VALUES ('nightly', 'incremental', ?, ?)
       ON CONFLICT DO NOTHING`,
    ).run(day, startedAt)
    if (r.changes) return Number(r.lastInsertRowid)
    const existing = db.prepare(
      `SELECT id FROM memory_sync_runs WHERE trigger = 'nightly' AND day = ? AND finished_at IS NULL`,
    ).get(day) as { id: number } | undefined
    if (!existing) return null
    db.prepare(
      `UPDATE memory_sync_runs SET started_at = ?, ok = NULL WHERE id = ? AND finished_at IS NULL`,
    ).run(startedAt, existing.id)
    return existing.id
  })()
}

export function finishRun(db: Database.Database, id: number, result: ConsolidateResult): void {
  const summary = result.bots.map(b => ({
    bot: b.bot, workspace: b.workspace, mode: b.mode, reason: b.reason, events_read: b.events_read,
    journal_added: b.journal_added, error: b.error ?? null,
  }))
  // Mark complete (`finished_at` non-null) ONLY on success; a failed pass
  // records `ok = 0` + summary while keeping `finished_at` NULL so the night
  // can retry cleanly.
  db.prepare('UPDATE memory_sync_runs SET finished_at = ?, ok = ?, summary = ? WHERE id = ?')
    .run(result.ok ? iso(new Date()) : null, result.ok ? 1 : 0, JSON.stringify(summary), id)
}

/** One nightly consolidation tick (exported for deterministic crash/retry tests). */
export function runNightlyTick(
  db: Database.Database = getDb(),
  now: Date = new Date(),
  run: (opts: { db: Database.Database; now?: Date }) => ConsolidateResult = runConsolidation,
): { claimed: boolean; id: number | null; result: ConsolidateResult | null } {
  const id = claimNightlyRun(db, now)
  if (id === null) return { claimed: false, id: null, result: null }
  const result = run({ db, now })
  finishRun(db, id, result)
  for (const b of result.bots) if (b.error) console.warn(`[memory-sync] ${b.bot}@${b.workspace ?? '?'}: ${b.error}`)
  return { claimed: true, id, result }
}

let timer: ReturnType<typeof setInterval> | null = null
let running = false

/** Host only (index.ts host-daemon block). Each tick re-reads the switch, so on/off needs no restart. */
export function startMemoryConsolidate(): void {
  if (timer) return
  const tick = () => {
    if (running) return
    running = true
    try {
      runNightlyTick(getDb())
    } catch (err) {
      console.warn('[memory-sync] nightly pass failed:', err instanceof Error ? err.message : err)
    } finally {
      running = false
    }
  }
  timer = setInterval(tick, CONSOLIDATE_TICK_MS)
  timer.unref?.()
}

export function stopMemoryConsolidate(): void {
  if (timer) clearInterval(timer)
  timer = null
}
