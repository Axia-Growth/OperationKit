/**
 * Workspace scorecard (obj 904923) — READ ONLY.
 *
 * Three numbers for one workspace over the last 7 days, each compared with the
 * 7 days before (rolling, counted back from now):
 *
 *  1. Rollback rate — `dev_ops_deploys` rows of THIS workspace that ended
 *     `rolled_back` or `rollback_failed`, out of its ended deploys (every status
 *     but `started`, which has no outcome yet), by `created_at`. Owner decision
 *     #2206 option A: a deploy saved with no workspace (merged-PR auto-deploys,
 *     delivery-loop deploys) is counted for NO workspace, never guessed.
 *  2. Request-to-done time — median of (time the card reached `done` −
 *     `objectives.created_at`) over cards with an `objective_events` status
 *     change to `done` in the window. A card that reached done more than once
 *     in a window counts once, at its last time.
 *  3. Step-in rate — of the cards with a status change to `done` or
 *     `cancelled` in the window, the share where a person answered a decision
 *     (`decisions.decided_by` is a person's username: not a bot, a relayed key
 *     or a saved answer), sent a correction (`session_corrections` created by
 *     a person) or closed the card (`objectives.terminal_by_human`). A card
 *     with several step-ins counts once.
 *
 * Every query filters on the card's / deploy's own workspace, so one
 * workspace's rows never count in another's numbers. It only SELECTs from
 * existing tables: no write, no new table, no migration.
 */
import type Database from 'better-sqlite3'
import { sqlTime } from '../lib/sqlite-util.js'
import {
  SCORECARD_WINDOW_DAYS,
  scorecardDirection,
  type ScorecardMetric,
  type WorkspaceScorecard,
} from '../../../shared/workspace-scorecard.js'

const DAY_MS = 24 * 60 * 60 * 1000

function metric(current: number | null, previous: number | null, currentCount: number, previousCount: number): ScorecardMetric {
  return {
    current,
    previous,
    current_count: currentCount,
    previous_count: previousCount,
    direction: scorecardDirection(current, previous),
  }
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

interface Window { from: string; to: string }

function rollbackRate(db: Database.Database, workspace: string, w: Window): { value: number | null; count: number } {
  const row = db.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status IN ('rolled_back', 'rollback_failed') THEN 1 ELSE 0 END), 0) AS rolled
    FROM dev_ops_deploys
    WHERE workspace = ?
      AND status <> 'started'
      AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
  `).get(workspace, w.from, w.to) as { total: number; rolled: number }
  return { value: row.total ? row.rolled / row.total : null, count: row.total }
}

function requestToDone(db: Database.Database, workspace: string, w: Window): { value: number | null; count: number } {
  const rows = db.prepare(`
    SELECT (MAX(julianday(e.created_at)) - julianday(o.created_at)) * 86400000.0 AS ms
    FROM objective_events e
    JOIN objectives o ON o.id = e.objective_id
    WHERE o.workspace = ?
      AND e.kind = 'status' AND e.to_value = 'done'
      AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) < julianday(?)
    GROUP BY o.id
  `).all(workspace, w.from, w.to) as Array<{ ms: number | null }>
  const values = rows.map(r => r.ms).filter((ms): ms is number => typeof ms === 'number' && ms >= 0)
  return { value: median(values), count: values.length }
}

function stepInRate(db: Database.Database, workspace: string, w: Window, hasUserKind: boolean): { value: number | null; count: number } {
  // A person = a `users` row that is not an agent identity (kind 'agent').
  const person = hasUserKind ? "COALESCE(u.kind, 'person') <> 'agent'" : '1 = 1'
  const row = db.prepare(`
    WITH finished AS (
      SELECT DISTINCT o.id AS id, o.terminal_by_human AS closed_by_person
      FROM objective_events e
      JOIN objectives o ON o.id = e.objective_id
      WHERE o.workspace = ?
        AND e.kind = 'status' AND e.to_value IN ('done', 'cancelled')
        AND julianday(e.created_at) >= julianday(?) AND julianday(e.created_at) < julianday(?)
    )
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN
             f.closed_by_person = 1
             OR EXISTS (
               SELECT 1 FROM decisions d JOIN users u ON LOWER(u.username) = LOWER(TRIM(d.decided_by))
               WHERE d.objective_id = f.id AND d.state = 'decided' AND ${person}
             )
             OR EXISTS (
               SELECT 1 FROM session_corrections c JOIN users u ON u.id = c.created_by
               WHERE c.objective_id = f.id AND ${person}
             )
           THEN 1 ELSE 0 END), 0) AS stepped
    FROM finished f
  `).get(workspace, w.from, w.to) as { total: number; stepped: number }
  return { value: row.total ? row.stepped / row.total : null, count: row.total }
}

export function buildWorkspaceScorecard(db: Database.Database, workspace: string, nowMs: number = Date.now()): WorkspaceScorecard {
  const span = SCORECARD_WINDOW_DAYS * DAY_MS
  const current: Window = { from: sqlTime(nowMs - span), to: sqlTime(nowMs) }
  const previous: Window = { from: sqlTime(nowMs - 2 * span), to: current.from }
  const hasUserKind = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).some(c => c.name === 'kind')

  const rollbackNow = rollbackRate(db, workspace, current)
  const rollbackBefore = rollbackRate(db, workspace, previous)
  const doneNow = requestToDone(db, workspace, current)
  const doneBefore = requestToDone(db, workspace, previous)
  const stepNow = stepInRate(db, workspace, current, hasUserKind)
  const stepBefore = stepInRate(db, workspace, previous, hasUserKind)

  return {
    workspace,
    window_days: SCORECARD_WINDOW_DAYS,
    now: new Date(nowMs).toISOString(),
    current_start: new Date(nowMs - span).toISOString(),
    previous_start: new Date(nowMs - 2 * span).toISOString(),
    rollback_rate: metric(rollbackNow.value, rollbackBefore.value, rollbackNow.count, rollbackBefore.count),
    request_to_done_ms: metric(doneNow.value, doneBefore.value, doneNow.count, doneBefore.count),
    step_in_rate: metric(stepNow.value, stepBefore.value, stepNow.count, stepBefore.count),
  }
}
