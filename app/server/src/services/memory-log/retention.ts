/**
 * Retention for the event log (obj 902185, docs/design/EVENT-LOG-MEMORY.md §12 "Retention").
 *
 * | data                                              | default      | setting                                   |
 * |---------------------------------------------------|--------------|-------------------------------------------|
 * | board, session, chat, decision, approval events   | keep forever | `memory_retention_days:events`            |
 * | session tool results (`session.tool_result`, `chat.tool`) | keep forever | `memory_retention_days:tool_results` |
 * | internal calls                                    | keep forever | `memory_retention_days:call_internal`     |
 * | client calls                                      | keep forever | `memory_retention_days:call_client`       |
 * | prospect calls                                    | keep forever | `memory_retention_days:call_prospect`     |
 *
 * Empty / no row / not a positive whole number = keep forever. A call whose meeting type
 * is `unknown` (it might be a client or a prospect) follows the SHORTER of the client and
 * prospect settings. Purge records (`memory.purged`) are never retained away.
 *
 * The pass runs once a night (host only, `startMemoryRetention`, after 03:00 UTC) as
 * `retention` purges through purge.ts: rows really removed, one ledger row per file.
 * Nothing runs while every setting is empty. Settings are changed only by an admin in the
 * browser (routes/memory-privacy.ts), and each change is a `setting_changes` row.
 */
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { getDb } from '../../db/index.js'
import type { MeetingType, MemoryFileRef } from '../../../../shared/memory-log.js'
import { readSettingTrimmed } from '../../lib/settings.js'
import { memoryDir } from './store.js'
import { executePurge, memoryFileKey, previewPurge, type PurgeCounts, type PurgeOp } from './purge.js'

export const RETENTION_KEYS = ['events', 'tool_results', 'call_internal', 'call_client', 'call_prospect'] as const
export type RetentionKey = typeof RETENTION_KEYS[number]
export const RETENTION_SETTING_PREFIX = 'memory_retention_days:'
export const retentionSettingKey = (k: RetentionKey) => `${RETENTION_SETTING_PREFIX}${k}`
/** The day (UTC, YYYY-MM-DD) of the last nightly pass. */
export const RETENTION_LAST_RUN_SETTING = 'memory_retention_last_run'
/** Longest retention a setting may hold (100 years): a guard against a typo, not a policy. */
export const RETENTION_MAX_DAYS = 36_500

export type RetentionDays = Record<RetentionKey, number | null>

export function parseRetentionDays(v: unknown): number | null {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (!s) return null
  if (!/^\d{1,6}$/.test(s)) return null
  const n = Number(s)
  return n >= 1 && n <= RETENTION_MAX_DAYS ? n : null
}

export function readRetention(db?: Database.Database): RetentionDays {
  const out = {} as RetentionDays
  for (const k of RETENTION_KEYS) out[k] = parseRetentionDays(readSettingTrimmed(db ?? getDb, retentionSettingKey(k)))
  return out
}

export function retentionConfigured(r: RetentionDays): boolean {
  return RETENTION_KEYS.some(k => r[k] !== null)
}

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000).toISOString()

/** The retention operations for one file kind (pure). */
export function retentionOps(kind: MemoryFileRef['kind'], r: RetentionDays, now: Date): PurgeOp[] {
  const ops: PurgeOp[] = []
  if (r.events !== null) ops.push({ op: 'retention', scope: 'events', before: daysBefore(now, r.events) })
  if (r.tool_results !== null) ops.push({ op: 'retention', scope: 'tool_results', before: daysBefore(now, r.tool_results) })
  if (kind === 'person') return ops
  const byType: Record<MeetingType, number | null> = {
    internal: r.call_internal,
    client: r.call_client,
    prospect: r.call_prospect,
    unknown: [r.call_client, r.call_prospect].filter((x): x is number => x !== null).reduce<number | null>((a, b) => (a === null ? b : Math.min(a, b)), null),
  }
  const groups = new Map<number, MeetingType[]>()
  for (const [type, days] of Object.entries(byType) as Array<[MeetingType, number | null]>) {
    if (days === null) continue
    groups.set(days, [...(groups.get(days) ?? []), type])
  }
  for (const [days, types] of [...groups].sort((a, b) => a[0] - b[0])) {
    ops.push({ op: 'retention', scope: 'calls', before: daysBefore(now, days), meeting_types: types })
  }
  return ops
}

const WS_FILE = /^([a-z0-9][a-z0-9_-]{0,63})(\.restricted)?\.db$/
const PERSON_FILE = /^(\d{1,12})\.db$/

/** Every memory file on disk (workspace, restricted, person). */
export function listMemoryFileRefs(dir = memoryDir()): MemoryFileRef[] {
  const out: MemoryFileRef[] = []
  let names: string[] = []
  try { names = fs.readdirSync(dir) } catch { return out }
  for (const n of names.sort()) {
    const m = WS_FILE.exec(n)
    if (m) out.push({ kind: m[2] ? 'restricted' : 'workspace', workspace: m[1] })
  }
  try {
    for (const n of fs.readdirSync(path.join(dir, 'people')).sort()) {
      const m = PERSON_FILE.exec(n)
      if (m && Number(m[1]) > 0) out.push({ kind: 'person', userId: Number(m[1]) })
    }
  } catch { /* no person files yet */ }
  return out
}

export interface RetentionRun {
  dry_run: boolean
  configured: boolean
  settings: RetentionDays
  files: Array<{ file: string; preview: PurgeCounts; ledger_id?: number | null; rows_removed?: number }>
  rows_removed: number
}

const sum = (c: PurgeCounts) => c.events + c.calls + c.segments + c.links + c.digests + c.attendees

/** One retention pass over every memory file. Dry run counts only. */
export function runMemoryRetention(opts: { now?: Date; dryRun?: boolean; db?: Database.Database; requestedBy?: string } = {}): RetentionRun {
  const main = opts.db ?? getDb()
  const now = opts.now ?? new Date()
  const settings = readRetention(main)
  const run: RetentionRun = { dry_run: !!opts.dryRun, configured: retentionConfigured(settings), settings, files: [], rows_removed: 0 }
  if (!run.configured) return run
  for (const ref of listMemoryFileRefs()) {
    const ops = retentionOps(ref.kind, settings, now)
    if (!ops.length) continue
    const preview = previewPurge(ref, ops)
    if (sum(preview) === 0) continue
    if (opts.dryRun) {
      run.files.push({ file: memoryFileKey(ref), preview })
      continue
    }
    const r = executePurge({ file: ref, reason: 'retention', requestedBy: opts.requestedBy ?? 'retention', ops, summary: 'nightly retention' }, { db: main })
    run.files.push({ file: memoryFileKey(ref), preview: r.counts, ledger_id: r.ledger_id, rows_removed: r.rows_removed })
    run.rows_removed += r.rows_removed
  }
  return run
}

// ── Nightly timer (host only) ───────────────────────────────────────────────

let timer: ReturnType<typeof setInterval> | null = null

function setLastRun(db: Database.Database, day: string): void {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(RETENTION_LAST_RUN_SETTING, day)
}

/** Runs the pass when it is past 03:00 UTC and it has not run today. Exported for tests. */
export function retentionTick(now = new Date(), db: Database.Database = getDb()): RetentionRun | null {
  const day = now.toISOString().slice(0, 10)
  if (now.getUTCHours() < 3) return null
  if (readSettingTrimmed(db ?? getDb, RETENTION_LAST_RUN_SETTING) === day) return null
  if (!retentionConfigured(readRetention(db))) return null
  setLastRun(db, day)
  const run = runMemoryRetention({ now, db })
  console.log(`[memory-log] retention pass: ${run.rows_removed} row(s) removed from ${run.files.length} file(s)`)
  return run
}

export function startMemoryRetention(): void {
  if (timer) return
  const tick = () => {
    try { retentionTick() } catch (err) {
      console.warn('[memory-log] retention pass failed:', err instanceof Error ? err.message : err)
    }
  }
  timer = setInterval(tick, 15 * 60_000)
  timer.unref?.()
}

export function stopMemoryRetention(): void {
  if (timer) clearInterval(timer)
  timer = null
}
