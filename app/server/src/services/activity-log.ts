/**
 * Write one `activity_log` row and broadcast it to the board (the activity feed).
 *
 * Moved out of routes/feed.ts (obj 902489, audit F25) so services never import a
 * route module: routes depend on services, never the other way round
 * (guard: services/import-direction.guard.test.ts).
 */
import { getDb } from '../db/index.js'
import { resolveWriteWorkspace } from './workspaces.js'
import { broadcast } from '../ws/index.js'
import type { ActivityEvent } from '@operationkit/shared'

/** activity_log.metadata is free text: one bad row must not 500 the whole feed. */
export function parseMetadata(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  try {
    return JSON.parse(raw as string) as Record<string, unknown>
  } catch {
    return null
  }
}

export function logActivity(event: {
  project: string
  workspace?: string
  objective_id?: number | null
  task_id?: number | null
  session_id?: string | null
  event_type: string
  title: string
  detail?: string | null
  metadata?: Record<string, unknown> | null
}): ActivityEvent {
  const db = getDb()
  const result = db.prepare(`
    INSERT INTO activity_log (project, workspace, objective_id, task_id, session_id, event_type, title, detail, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.project,
    resolveWriteWorkspace(event.workspace),
    event.objective_id || null,
    event.task_id || null,
    event.session_id || null,
    event.event_type,
    event.title,
    event.detail || null,
    event.metadata ? JSON.stringify(event.metadata) : null,
  )

  const row = db.prepare('SELECT * FROM activity_log WHERE id = ?').get(result.lastInsertRowid) as Record<string, unknown>
  const parsed: ActivityEvent = { ...row, metadata: parseMetadata(row.metadata) } as ActivityEvent

  broadcast({ type: 'activity', payload: parsed })
  return parsed
}
