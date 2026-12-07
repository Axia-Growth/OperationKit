import { defaultWorkspaceSlug } from '../services/workspaces.js'
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import { visibilityClauseFor, type VisibilityMembership } from '../lib/agent-control.js'
import { parseMetadata } from '../services/activity-log.js'
import type { ActivityEvent } from '@operationkit/shared'

const router = Router()

/**
 * Phase 5: gate feed reads on workspace membership. Admins pass through.
 * Members must belong to the workspace they're asking about; missing param
 * is rejected rather than defaulting to 'example' (silent leak in the legacy code).
 */
function checkFeedWorkspace(req: AuthRequest, workspace: string): string | null {
  const user = req.user!
  if (user.role === 'admin') return null
  if (!workspace) return 'workspace query param required'
  if (!userHasWorkspace(user.id, workspace)) return `No access to workspace '${workspace}'`
  return null
}

/**
 * F10 (obj 902474): a member whose membership is `objective_visibility = 'own'`
 * sees only their own cards on the board, so the feed must not show the rest.
 * Returns a predicate on `activity_log` rows (events with no card stay visible:
 * they are workspace-level) plus a predicate on `objectives o`. Admins and 'all'
 * memberships get the whole workspace, same rule as the board list.
 */
function feedVisibility(req: AuthRequest, workspace: string): { events: string; cards: string; params: unknown[] } {
  const user = req.user!
  if (user.role === 'admin') return { events: '', cards: '', params: [] }
  // Read objective_visibility here: getUserWorkspaces() does not select it.
  const memberships = getDb()
    .prepare('SELECT workspace, objective_visibility FROM user_workspaces WHERE user_id = ? AND workspace = ?')
    .all(user.id, workspace) as VisibilityMembership[]
  const vis = visibilityClauseFor({ id: user.id, role: user.role }, memberships, workspace)
  if (!vis) return { events: ' AND 0', cards: ' AND 0', params: [] }
  return {
    events: ` AND (objective_id IS NULL OR objective_id IN (SELECT o.id FROM objectives o WHERE ${vis.sql}))`,
    cards: ` AND ${vis.sql}`,
    params: vis.params,
  }
}

function withMetadata(rows: Array<Record<string, unknown>>): ActivityEvent[] {
  return rows.map(row => ({ ...row, metadata: parseMetadata(row.metadata) })) as ActivityEvent[]
}

// ── GET /api/projects/:project/feed ──
// Returns unified activity timeline for a project

router.get('/projects/:project/feed', requireAuth, (req: AuthRequest, res) => {
  const project = req.params.project as string
  const workspace = (req.query.workspace as string) || defaultWorkspaceSlug()
  const err = checkFeedWorkspace(req, workspace)
  if (err) {
    res.status(403).json({ error: err })
    return
  }
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200)
  const before = req.query.before as string | undefined // cursor pagination

  const db = getDb()
  const vis = feedVisibility(req, workspace)

  // Get activity_log events for this project
  const query = `
    SELECT * FROM activity_log
    WHERE project = ? AND workspace = ?${vis.events}
    ${before ? 'AND created_at < ?' : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `
  const params: unknown[] = [project, workspace, ...vis.params]
  if (before) params.push(before)
  params.push(limit)

  const events = db.prepare(query).all(...params) as Array<Record<string, unknown>>

  const parsed = withMetadata(events)

  // Also return summary stats
  const stats = db.prepare(`
    SELECT
      COUNT(*) as total_events,
      SUM(CASE WHEN event_type = 'session_end' THEN 1 ELSE 0 END) as sessions_completed,
      SUM(CASE WHEN event_type = 'blocker' THEN 1 ELSE 0 END) as blockers,
      SUM(CASE WHEN event_type = 'error' THEN 1 ELSE 0 END) as errors
    FROM activity_log
    WHERE project = ? AND workspace = ?${vis.events}
  `).get(project, workspace, ...vis.params) as Record<string, number>

  // Get active objectives for this project (F10: not cancelled or deleted, and
  // only the cards this person may see on the board).
  const activeObjectives = db.prepare(`
    SELECT o.id, o.title, o.status, o.agent_context, o.session_id,
           o.last_session_summary, o.has_blockers
    FROM objectives o
    WHERE o.project = ? AND o.workspace = ? AND o.status NOT IN ('done', 'cancelled')
      AND o.deleted_at IS NULL${vis.cards}
    ORDER BY o.updated_at DESC
  `).all(project, workspace, ...vis.params)

  res.json({
    events: parsed,
    stats,
    active_objectives: activeObjectives,
    has_more: parsed.length === limit,
  })
})

// ── GET /api/projects/:project/feed/live ──
// Returns only recent events (last 5 minutes) for polling

router.get('/projects/:project/feed/live', requireAuth, (req: AuthRequest, res) => {
  const project = req.params.project as string
  const workspace = (req.query.workspace as string) || defaultWorkspaceSlug()
  const err = checkFeedWorkspace(req, workspace)
  if (err) {
    res.status(403).json({ error: err })
    return
  }
  const since = (req.query.since as string) || new Date(Date.now() - 5 * 60 * 1000).toISOString()

  const db = getDb()
  const vis = feedVisibility(req, workspace)
  const events = db.prepare(`
    SELECT * FROM activity_log
    WHERE project = ? AND workspace = ? AND created_at > ?${vis.events}
    ORDER BY created_at ASC
  `).all(project, workspace, since, ...vis.params) as Array<Record<string, unknown>>

  res.json(withMetadata(events))
})

// ── GET /api/feed/all ──
// Cross-project feed — everything recent

router.get('/feed/all', requireAuth, (req: AuthRequest, res) => {
  const workspace = (req.query.workspace as string) || defaultWorkspaceSlug()
  const err = checkFeedWorkspace(req, workspace)
  if (err) {
    res.status(403).json({ error: err })
    return
  }
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200)

  const db = getDb()
  const vis = feedVisibility(req, workspace)
  const events = db.prepare(`
    SELECT * FROM activity_log
    WHERE workspace = ?${vis.events}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(workspace, ...vis.params, limit) as Array<Record<string, unknown>>

  res.json(withMetadata(events))
})

export default router
