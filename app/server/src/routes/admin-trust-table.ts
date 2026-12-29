/**
 * Workspace trust table (obj 904922). Mounted under /api/admin, so the admin.ts
 * facade already applies requireAuth + requireAdmin (agent keys and members are
 * refused there).
 *
 *   GET /api/admin/trust-table/:workspace
 *       → TrustTableView: rows, one column per bot that may work there, each
 *         cell a level DERIVED now from the existing settings. Nothing stored.
 *   PUT /api/admin/trust-table/:workspace/bots/:slug/cells/:row { level, expires_at? }
 *       Changes ONE cell by calling the owning setting's own service function
 *       (services/trust-table.ts). Only an admin signed in in the browser
 *       (session cookie; no agent key, no bearer token, no card session).
 *       Deploy, spend, legal and destructive are never raised above Ask.
 */
import { Router, type Response } from 'express'
import { isBrowserAdmin, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { logActivity } from '../services/activity-log.js'
import { getWorkspace } from '../services/workspaces.js'
import { changeTrustCell, TrustTableError, trustTableView } from '../services/trust-table.js'

const router = Router()

function workspaceOr404(req: AuthRequest, res: Response): string | null {
  const slug = String(req.params.workspace || '').trim()
  const ws = slug ? getWorkspace(slug) : undefined
  if (!ws) {
    res.status(404).json({ error: `No workspace "${slug}"` })
    return null
  }
  return ws.slug
}

router.get('/trust-table/:workspace', (req: AuthRequest, res) => {
  const workspace = workspaceOr404(req, res)
  if (!workspace) return
  res.json(trustTableView(getDb(), workspace, isBrowserAdmin(req)))
})

router.put('/trust-table/:workspace/bots/:slug/cells/:row', (req: AuthRequest, res) => {
  if (!isBrowserAdmin(req) || !req.user) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can change the trust table. A bot, an API key or a card run never can.', code: 'owner_only' })
    return
  }
  const workspace = workspaceOr404(req, res)
  if (!workspace) return
  const db = getDb()
  try {
    const result = changeTrustCell(db, {
      workspace,
      slug: String(req.params.slug || ''),
      row: String(req.params.row || ''),
      level: req.body?.level,
      expiresAt: req.body?.expires_at,
      actor: { id: req.user.id, username: req.user.username },
    })
    if (result.applied.length) {
      try {
        logActivity({
          project: 'operationkit',
          workspace,
          event_type: 'decision',
          title: `${req.user.username} changed the trust table: ${String(req.params.slug)} / ${result.cell.row}: ${result.from} to ${result.cell.level}`.slice(0, 200),
          detail: result.applied.join('; '),
          metadata: { kind: 'trust_table_change', workspace, slug: String(req.params.slug), row: result.cell.row, from: result.from, to: result.cell.level, applied: result.applied, user_id: req.user.id },
        })
      } catch {
        /* the setting and its own audit rows are written; the feed line is best-effort */
      }
    }
    res.json({ ...result, table: trustTableView(db, workspace, true) })
  } catch (e) {
    if (e instanceof TrustTableError) {
      res.status(e.status).json({ error: e.message, code: e.code })
      return
    }
    throw e
  }
})

export default router
