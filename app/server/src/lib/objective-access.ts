/**
 * Owner-level access to one objective's session intel and timeline (Phase 5).
 *
 * Intel and the timeline expose session summaries, blockers and file ops, so a
 * member must own the objective (creator, primary assignee or a listed
 * assignee) in a workspace they belong to; admins pass. Returns the error to
 * surface (404 vs 403), or null on pass. Used by `GET /api/objectives/:id/intel`
 * (routes/reviews.ts) and `GET /api/objectives/:id/timeline` (index.ts).
 */
import { getDb } from '../db/index.js'
import type { AuthRequest } from '../middleware/auth.js'
import { getUserWorkspaces } from '../middleware/workspace.js'

export function checkObjectiveAccess(req: AuthRequest, objectiveId: number): { status: number; error: string } | null {
  const user = req.user!
  if (user.role === 'admin') return null
  const db = getDb()
  const row = db
    .prepare('SELECT workspace, created_by, assigned_user_id FROM objectives WHERE id = ?')
    .get(objectiveId) as { workspace: string; created_by: number | null; assigned_user_id: number | null } | undefined
  if (!row) return { status: 404, error: 'Objective not found' }
  const memberships = new Set(getUserWorkspaces(user.id).map(w => w.workspace))
  if (!memberships.has(row.workspace)) return { status: 403, error: 'No access to this objective' }
  if (row.created_by !== user.id && row.assigned_user_id !== user.id) {
    // Check the multi-assignee join table before denying — this caller may be
    // one of several listed assignees even when they're not the primary.
    const extra = db
      .prepare('SELECT 1 FROM objective_assignees WHERE objective_id = ? AND user_id = ?')
      .get(objectiveId, user.id)
    if (!extra) return { status: 403, error: 'No access to this objective' }
  }
  return null
}
