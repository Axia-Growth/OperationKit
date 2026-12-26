/**
 * Structured merge hold routes (obj 904725, loop L-47).
 *
 *   GET /api/objectives/:id/merge-hold
 *     The hold state (who set it, when, why) plus the audit trail. Anyone who
 *     can read the card.
 *
 *   POST /api/objectives/:id/merge-hold/lift
 *     Lifts the hold. Only a PERSON signed in to the web app (httpOnly
 *     cookie — never an agent key, a legacy API key, a card session token or
 *     a card browser session, same guard as the spend ceiling route) who is
 *     an admin or the card's owner. A bot or a card worker can set the hold
 *     at filing time (`services/merge-hold.ts` writers) but can never lift
 *     it. Every lift is a `merge_hold_audit` row.
 */
import type { Response, Router } from 'express'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { canReadObjective, mapObjective, requireOwnership } from '../services/objectives-helpers.js'
import { liftMergeHold, mergeHoldAuditRows } from '../services/merge-hold.js'
import { broadcast } from '../ws/index.js'

function loadReadable(req: AuthRequest, res: Response): Objective | null {
  const objective = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(req.params.id) as Objective | undefined
  if (!objective || !canReadObjective(req, objective)) {
    res.status(404).json({ error: 'Objective not found' })
    return null
  }
  return objective
}

export function registerObjectiveMergeHoldRoutes(router: Router): void {
  router.get('/:id/merge-hold', (req: AuthRequest, res) => {
    const objective = loadReadable(req, res)
    if (!objective) return
    res.json({
      merge_hold: !!objective.merge_hold,
      merge_hold_set_by: objective.merge_hold_set_by ?? null,
      merge_hold_set_at: objective.merge_hold_set_at ?? null,
      merge_hold_note: objective.merge_hold_note ?? null,
      merge_hold_lifted_by: objective.merge_hold_lifted_by ?? null,
      merge_hold_lifted_at: objective.merge_hold_lifted_at ?? null,
      audit: mergeHoldAuditRows(getDb(), objective.id),
    })
  })

  router.post('/:id/merge-hold/lift', (req: AuthRequest, res) => {
    const objective = loadReadable(req, res)
    if (!objective) return
    if (!isBrowserPerson(req)) {
      res.status(403).json({ error: 'Only a person signed in to the web app can lift a merge hold', code: 'browser_person_only' })
      return
    }
    const ownershipError = requireOwnership(req, objective)
    if (ownershipError) {
      res.status(403).json({ error: 'Only the card\'s owner or an admin can lift its merge hold', code: 'not_owner_or_admin' })
      return
    }
    const db = getDb()
    const r = liftMergeHold(db, objective.id, { actor: req.user!.username || `user ${req.user!.id}`, actorKind: req.user!.role === 'admin' ? 'admin' : 'owner' })
    if (!r.ok) {
      res.status(r.code === 'not_found' ? 404 : 409).json({ error: r.error, code: r.code })
      return
    }
    const row = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objective.id) as Objective
    try { broadcast({ type: 'objective_updated', payload: mapObjective(row) }) } catch { /* board refresh is best effort */ }
    res.json({ merge_hold: false, lifted_by: row.merge_hold_lifted_by, lifted_at: row.merge_hold_lifted_at })
  })
}
