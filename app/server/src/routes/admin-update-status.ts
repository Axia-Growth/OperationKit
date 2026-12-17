/**
 * Is a newer version of Operation Kit available? (obj 904177). Mounted under
 * /api/admin, so admin.ts already applies requireAuth + requireAdmin (agent keys
 * are rejected). READ-ONLY: it never updates, restarts or deploys anything; the
 * update stays one command a person runs on the server (INSTALL.md, Updating).
 *
 *   GET /api/admin/update-status → services/update-check.ts UpdateStatus
 */
import { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { getUpdateStatus, updateCommands } from '../services/update-check.js'

const router = Router()

router.get('/update-status', async (_req: AuthRequest, res) => {
  try {
    res.json(await getUpdateStatus({ db: getDb() }))
  } catch {
    const cmds = updateCommands()
    res.json({ state: 'unknown', message: 'Could not check for a newer version just now.', repo: null, branch: null, running: null, latest: null, latest_date: null, behind_by: 0, steps_url: null, changes_url: null, checked_at: null, update_command: cmds.update, check_command: cmds.check })
  }
})

export default router
