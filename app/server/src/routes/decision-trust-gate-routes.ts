/**
 * Decision inbox Phase 3/3 (obj 904839): per-owner trust proposals.
 *
 *   GET  /api/decisions/trust-gates             the caller's OWN proposals and gates
 *   POST /api/decisions/trust-gates/:id/accept  open it (the owner's click; never automatic)
 *   POST /api/decisions/trust-gates/:id/decline keep asking; the streak restarts
 *   POST /api/decisions/trust-gates/:id/close   "Ask me again": tighten an open gate
 *   GET|PUT /api/decisions/trust-gates/switches {trust_gates?, approve_merge?}: 'off' | 'on'
 *        (both default OFF; PUT = install admin in the browser, each change a setting_changes row)
 *
 * A person signed in to the web app only (never an agent key, a bearer token or
 * a card session). Every gate is the owner's alone: another person's gate is a
 * 404, install admins included. 404 while `decision_trust_gates_enabled` is off,
 * except `close` (tightening only ever narrows what a bot may do).
 */
import type { Response, Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { isBrowserPerson } from '../lib/message-provenance.js'
import {
  acceptTrustGate,
  closeTrustGate,
  declineTrustGate,
  listTrustGatesForOwner,
  refreshTrustGates,
  trustGateView,
  type GateActionResult,
} from '../services/decision-trust-gates.js'
import { TRUST_GATES_SETTING, trustGatesEnabled } from '../services/decision-trust-streaks.js'
import { APPROVE_MERGE_SETTING, approveMergeEnabled } from '../services/decision-approve-merge.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { logActivity } from '../services/activity-log.js'

function switches(db: ReturnType<typeof getDb>) {
  return { trust_gates: trustGatesEnabled(db) ? 'on' : 'off', approve_merge: approveMergeEnabled(db) ? 'on' : 'off' }
}

type Person = { id: number; username: string }

function browserPerson(req: AuthRequest, res: Response): Person | null {
  if (req.agentKey || !req.user || !isBrowserPerson(req)) {
    res.status(403).json({ error: 'Trust proposals are for a person signed in to the web app.', code: 'browser_only' })
    return null
  }
  return { id: req.user.id, username: req.user.username }
}

function send(res: Response, r: GateActionResult): void {
  if (!r.ok) {
    res.status(r.status).json({ error: r.error, code: r.code })
    return
  }
  res.json({ gate: trustGateView(getDb(), r.gate) })
}

export function registerTrustGateRoutes(router: Router): void {
  router.get('/trust-gates/switches', requireAuth, (req: AuthRequest, res) => {
    if (!browserPerson(req, res)) return
    res.json({ switches: switches(getDb()) })
  })

  router.put('/trust-gates/switches', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only an install admin can change these switches.', code: 'not_install_admin' })
      return
    }
    const changes: Array<[string, 'off' | 'on']> = []
    for (const [field, key] of [['trust_gates', TRUST_GATES_SETTING], ['approve_merge', APPROVE_MERGE_SETTING]] as const) {
      const v = req.body?.[field]
      if (v === undefined) continue
      if (v !== 'off' && v !== 'on') {
        res.status(400).json({ error: `${field} must be off or on` })
        return
      }
      changes.push([key, v])
    }
    if (!changes.length) {
      res.status(400).json({ error: 'Nothing to change: send trust_gates and/or approve_merge.' })
      return
    }
    const db = getDb()
    for (const [key, mode] of changes) {
      const oldValue = readSetting(db, key)
      const newValue = mode === 'on' ? '1' : '0'
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, newValue)
      recordSettingChange(db, { key, oldValue, newValue, actor: user.username, actorUserId: user.id, via: 'trust_gates' })
      logActivity({ project: 'operationkit', event_type: 'decision', title: `${key} set to ${mode} by ${user.username}`, metadata: { kind: 'decision_policy_switch', key, mode } })
    }
    res.json({ switches: switches(db) })
  })

  router.get('/trust-gates', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    const db = getDb()
    if (!trustGatesEnabled(db)) {
      res.json({ enabled: false, gates: [] })
      return
    }
    try {
      refreshTrustGates(db)
    } catch (err) {
      console.warn('[trust-gates] refresh failed:', err instanceof Error ? err.message : String(err))
    }
    res.json({ enabled: true, gates: listTrustGatesForOwner(db, user.id).map(g => trustGateView(db, g)) })
  })

  const action = (name: 'accept' | 'decline' | 'close') =>
    (req: AuthRequest, res: Response) => {
      const user = browserPerson(req, res)
      if (!user) return
      const db = getDb()
      if (name !== 'close' && !trustGatesEnabled(db)) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      send(res, name === 'accept' ? acceptTrustGate(db, id, user) : name === 'decline' ? declineTrustGate(db, id, user) : closeTrustGate(db, id, user))
    }
  router.post('/trust-gates/:id/accept', requireAuth, action('accept'))
  router.post('/trust-gates/:id/decline', requireAuth, action('decline'))
  router.post('/trust-gates/:id/close', requireAuth, action('close'))
}
