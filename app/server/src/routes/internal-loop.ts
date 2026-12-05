/**
 * A card worker reads the loop its card belongs to (obj 902221, docs/design/LOOPS.md §5.2).
 *
 *   GET /api/internal/objectives/:id/loop
 *
 * Own card only: the caller must present THAT card's `X-CC-Session-Token` (no
 * token = 401, another card's token = 403), the same rule as the own-card memory
 * file routes. Read-only. It returns the loop's number, title, state and owner
 * (server data) and its goal and context inside ONE untrusted frame (boundary
 * 21, source `loop`): they were written by a bot or a person.
 *
 * `{ loop: null }` when the card is in no loop. 403 `loops_disabled` while
 * `settings.loops_enabled` is off. On CARD_SESSION_ROUTES, so a jailed worker
 * reaches it.
 */
import type { Request, Response, Router } from 'express'
import { withSandboxCardGuard } from '../lib/card-session-scope.js'
import { requireBoardPrincipal } from '../middleware/internal-board-auth.js'
import { sessionTokenFromHeaders } from '../lib/session-trust.js'
import { getDb } from '../db/index.js'
import { formatLoopId, type LoopRow } from '../../../shared/loops.js'
import { activeHelpers, loopsEnabled } from '../services/loops/core.js'
import { loopUrl } from '../services/loops/feed.js'
import { frameLoopProse } from '../services/loops/prompt.js'

function ownCard(req: Request, res: Response): number | null {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'invalid objective id' })
    return null
  }
  if (!sessionTokenFromHeaders(req.headers as Record<string, string | string[] | undefined>)) {
    res.status(401).json({ error: 'X-CC-Session-Token (CC_SESSION_TOKEN) is required', code: 'session_token_required' })
    return null
  }
  const principal = requireBoardPrincipal(req, res)
  if (!principal) return null
  if (principal.kind !== 'session' || principal.objectiveId !== id) {
    res.status(403).json({ error: "A session may only read its own card's loop", code: 'not_own_card' })
    return null
  }
  return id
}

export function registerInternalLoopRoutes(router: Router): void {
  router.get('/objectives/:id/loop', withSandboxCardGuard((req, res) => {
    const id = ownCard(req, res)
    if (id === null) return
    const db = getDb()
    if (!loopsEnabled(db)) {
      res.status(403).json({ error: 'Loops are switched off on this install (settings.loops_enabled)', code: 'loops_disabled' })
      return
    }
    try {
      const l = db.prepare('SELECT l.* FROM loop_cards lc JOIN loops l ON l.id = lc.loop_id WHERE lc.objective_id = ?').get(id) as LoopRow | undefined
      if (!l) {
        res.json({ objective_id: id, loop: null })
        return
      }
      res.json({
        objective_id: id,
        loop: {
          id: l.id,
          ref: formatLoopId(l.id),
          title: l.title,
          state: l.state,
          owner_bot: l.owner_bot,
          helpers: activeHelpers(db, l.id),
          workspace: l.workspace,
          url: loopUrl(l.id),
        },
        // The goal and context, framed: written by a bot or a person.
        framed: frameLoopProse(db, l, { reader: `card:${id}`, objectiveId: id, updates: 0, withOrigin: false }),
      })
    } catch (err) {
      console.error('[internal-loop] read failed:', (err as Error)?.message ?? err)
      res.status(500).json({ error: 'loop read failed' })
    }
  }))
}
