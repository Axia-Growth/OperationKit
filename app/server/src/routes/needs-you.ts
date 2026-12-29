/**
 * obj 904931 — GET /api/needs-you/count: the ONE Needs-you count.
 *
 *   ?workspace=<slug>   one workspace (absent or `all` = every workspace the person can see)
 *   ?owner=all          an install admin's "All" decisions (obj 905148; default and every member: Mine)
 *   ?part=decisions|cards|goals   also return that part's rows (exactly as many as its number)
 *
 * Answers {total, parts: {decisions, cards, goals}, split, rows?, …} for the
 * signed-in person. The sidebar, the Board, Goals, Notifications, the Needs
 * you page and the per-bot chips all read this; none keeps a query of its own.
 * The whole rule is services/needs-you-count.ts.
 */
import { Router, type Response } from 'express'
import { isNeedsYouPart } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { asyncHandler } from '../lib/async-handler.js'
import { listAgents as listChatAgents } from '../services/agent-chat/engine.js'
import { needsYouCount, needsYouResponse, type NeedsYouAgent } from '../services/needs-you-count.js'

const router = Router()

export function needsYouAgents(): NeedsYouAgent[] {
  try {
    return listChatAgents().agents.map(a => ({ slug: a.slug, name: a.name, ...(a.aliases?.length ? { aliases: a.aliases } : {}) }))
  } catch {
    return []
  }
}

export function needsYouWorkspaceParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const ws = raw.trim()
  return ws && ws !== 'all' ? ws : null
}

router.get('/count', requireAuth, asyncHandler(async (req: AuthRequest, res: Response) => {
  if (req.agentKey || !req.user) {
    res.status(403).json({ error: 'The Needs you count is for a person signed in to the web UI' })
    return
  }
  const part = isNeedsYouPart(req.query.part) ? req.query.part : null
  if (req.query.part != null && !part) {
    res.status(400).json({ error: 'part must be decisions, cards or goals' })
    return
  }
  const count = await needsYouCount(
    getDb(),
    { id: req.user.id, role: req.user.role, ownerScope: req.query.owner === 'all' ? 'all' : 'mine' },
    { workspace: needsYouWorkspaceParam(req.query.workspace) },
  )
  res.json(needsYouResponse(count, needsYouAgents(), part))
}))

export default router
