import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { getUserWorkspaces } from '../middleware/workspace.js'
import { getOpenTasksBlock } from '../services/mentor-context.js'

const router = Router()
router.use(requireAuth)

// GET /api/briefing/briefing
// Aggregates live board state + vault open loops for the daily briefing.
// Phase 5: members only see board rows from workspaces they belong to AND that
// they created/are assigned to — mirroring `GET /api/objectives`. Admins see all,
// except through an agent key with a workspace list (obj 902467): then only those.
router.get('/briefing', (req: AuthRequest, res) => {
  const db = getDb()
  const user = req.user!

  type Row = {
    id: number
    title: string
    status: string
    workspace: string
    updated_at: string
    has_blockers: number
  }

  // obj 902467 (audit F3): the workspaces this caller may see. A person: admin
  // = every workspace (null), member = their memberships. An agent key with a
  // workspace list narrows that further — an admin's workspace-scoped key sees
  // ONLY its own workspaces, in the board rows AND in the open-loops text (a
  // plain string the guard's response scrubber cannot filter).
  const personWs: string[] | null = user.role === 'admin'
    ? null
    : getUserWorkspaces(user.id).map(w => w.workspace)
  const keyWs = req.agentKey?.workspaces ?? null
  const allowedWorkspaces: string[] | null = keyWs
    ? (personWs === null ? [...keyWs] : personWs.filter(w => keyWs.includes(w)))
    : personWs

  let rows: Row[]
  // Status set reflects shared types: queue|working|review|done. The `blocked`
  // facet is derived from has_blockers (column), not a status value.
  if (allowedWorkspaces !== null && allowedWorkspaces.length === 0) {
    rows = []
  } else if (user.role === 'admin') {
    const wsClause = allowedWorkspaces === null ? '' : `AND workspace IN (${allowedWorkspaces.map(() => '?').join(',')})`
    rows = db.prepare(`
      SELECT id, title, status, workspace, updated_at, has_blockers
      FROM objectives
      WHERE status IN ('working', 'review')
        ${wsClause}
      ORDER BY updated_at DESC
    `).all(...(allowedWorkspaces ?? [])) as Row[]
  } else {
    const userWs = allowedWorkspaces ?? []
    const placeholders = userWs.map(() => '?').join(',')
    rows = db.prepare(`
      SELECT id, title, status, workspace, updated_at, has_blockers
      FROM objectives
      WHERE status IN ('working', 'review')
        AND workspace IN (${placeholders})
        AND (assigned_user_id = ? OR created_by = ?)
      ORDER BY updated_at DESC
    `).all(...userWs, user.id, user.id) as Row[]
  }

  const inProgress = rows.filter(r => r.status === 'working' && !r.has_blockers)
  const blocked = rows.filter(r => r.status === 'working' && !!r.has_blockers)
  const needsReview = rows.filter(r => r.status === 'review')

  // Phase 6: getOpenTasksBlock honors `allowedWorkspaces` (computed above), so
  // other workspaces' open loops are filtered out at the disk-walk stage.
  const openLoops = getOpenTasksBlock({ allowedWorkspaces })

  res.json({
    asOf: new Date().toISOString(),
    board: { inProgress, blocked, needsReview },
    openLoops,
    gmail: { available: false, note: 'Connect via Assistant chat — use MCP tools gmail_list and calendar_list from within a session' },
    calendar: { available: false, note: 'Connect via Assistant chat — use MCP tools gmail_list and calendar_list from within a session' },
  })
})

export default router
