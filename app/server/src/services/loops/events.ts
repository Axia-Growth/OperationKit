/**
 * The loop timeline (obj 902217, docs/design/LOOPS.md §3 `loop_events`).
 *
 * `appendLoopEvent` is the ONLY writer of `loop_events`. The table is
 * append-only: the schema's triggers abort every UPDATE and DELETE, and
 * `loop-events.guard.test.ts` fails if any other file inserts into it or any
 * file tries to update or delete a row. A correction is a new event.
 *
 * Every append also moves the loop's activity clocks forward (never back):
 * `last_activity_at` always, `last_bot_activity_at` when the owner bot or a
 * helper bot wrote it.
 */
import type Database from 'better-sqlite3'
import { LOOP_EVENT_KINDS, LOOP_UPDATE_MAX_CHARS, type LoopEventKind, type LoopEventRow } from '../../../../shared/loops.js'
import { LoopError, actorName, actorKeyMeta, nowIso, type LoopActor } from './core.js'

type Db = Database.Database

const KINDS = new Set<string>(LOOP_EVENT_KINDS)
const META_MAX_CHARS = 8000

export interface AppendLoopEventInput {
  loopId: number
  actor: LoopActor
  kind: LoopEventKind
  body?: string | null
  objectiveId?: number | null
  decisionId?: number | null
  prUrl?: string | null
  meta?: Record<string, unknown> | null
  /** Defaults to now. */
  at?: string
}

/** Append one timeline item. Returns its id. */
export function appendLoopEvent(db: Db, e: AppendLoopEventInput): number {
  if (!KINDS.has(e.kind)) throw new LoopError('invalid_input', `Unknown loop event kind "${e.kind}"`)
  const body = e.body == null ? null : String(e.body).slice(0, LOOP_UPDATE_MAX_CHARS)
  const metaObj = { ...actorKeyMeta(e.actor), ...(e.meta ?? {}) }
  let meta: string | null = Object.keys(metaObj).length ? JSON.stringify(metaObj) : null
  if (meta && meta.length > META_MAX_CHARS) meta = JSON.stringify({ truncated: true })
  const at = e.at ?? nowIso()
  const r = db.prepare(
    `INSERT INTO loop_events (loop_id, at, actor_type, actor, kind, body, objective_id, decision_id, pr_url, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(e.loopId, at, e.actor.type, actorName(e.actor), e.kind, body, e.objectiveId ?? null, e.decisionId ?? null, e.prUrl ?? null, meta)
  // A clock never moves backwards: the sweep mirrors a card move with the time
  // it happened, which can be older than the loop's last activity (obj 902224).
  const later = (col: string) => `${col} = CASE WHEN ${col} IS NULL OR ${col} < @at THEN @at ELSE ${col} END`
  if (e.actor.type === 'bot') {
    db.prepare(`UPDATE loops SET ${later('last_activity_at')}, ${later('last_bot_activity_at')}, ${later('updated_at')} WHERE id = @id`).run({ at, id: e.loopId })
  } else {
    db.prepare(`UPDATE loops SET ${later('last_activity_at')}, ${later('updated_at')} WHERE id = @id`).run({ at, id: e.loopId })
  }
  return Number(r.lastInsertRowid)
}

/** Newest first. `before` = an event id: returns older items (cursor paging). */
export function listLoopEvents(db: Db, loopId: number, opts: { before?: number | null; limit?: number } = {}): LoopEventRow[] {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)))
  if (opts.before != null) {
    return db.prepare('SELECT * FROM loop_events WHERE loop_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(loopId, opts.before, limit) as LoopEventRow[]
  }
  return db.prepare('SELECT * FROM loop_events WHERE loop_id = ? ORDER BY id DESC LIMIT ?').all(loopId, limit) as LoopEventRow[]
}
