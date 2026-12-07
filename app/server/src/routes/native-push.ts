/**
 * iPhone app push for Needs-you decisions (obj 902334). See services/native-push.ts.
 *
 *   /api/native-push/*   SIGNED IN, behind Access (not on the bypass list).
 *     GET    /status        { enabled, reason } — the app registers only when enabled
 *     GET    /devices       this person's registered phones (no tokens)
 *     POST   /devices       { token, platform: 'ios', environment?, label? } — register this phone
 *     DELETE /devices/:id   forget one of this person's phones
 *
 * Writes need a PERSON signed in to the app (the session cookie): never an
 * agent key (off the agent-key surface: agent-key-guard has no rule for this
 * path), a card session token or a card-browser session. Registering a phone is
 * refused with 409 `push_off` while push is off, so nothing is stored early.
 */
import { Router, type Response } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { deviceLabel } from '../services/home-screen-app.js'
import {
  NativePushError,
  listDevices,
  nativePushStatus,
  registerDevice,
  revokeDevice,
} from '../services/native-push.js'

export const nativePushRouter = Router()

function personOnly(req: AuthRequest, res: Response): number | null {
  if (!req.user) {
    res.status(401).json({ error: 'Sign in first' })
    return null
  }
  // The app's session cookie, like /api/home-screen-app: a Bearer JWT is a script, not the phone.
  if (req.authVia !== 'session' || !req.cookies?.token) {
    res.status(403).json({ error: 'Only a person signed in to the app can manage their phones', code: 'not_a_person' })
    return null
  }
  return req.user.id
}

nativePushRouter.get('/status', requireAuth, (_req: AuthRequest, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(nativePushStatus(getDb()))
})

nativePushRouter.get('/devices', requireAuth, (req: AuthRequest, res: Response) => {
  const userId = personOnly(req, res)
  if (userId == null) return
  res.json({ devices: listDevices(getDb(), userId) })
})

nativePushRouter.post('/devices', requireAuth, (req: AuthRequest, res: Response) => {
  const userId = personOnly(req, res)
  if (userId == null) return
  const db = getDb()
  if (!nativePushStatus(db).enabled) {
    res.status(409).json({ error: 'Push notifications are not switched on for this install', code: 'push_off' })
    return
  }
  const body = (req.body ?? {}) as Record<string, unknown>
  try {
    const row = registerDevice(db, userId, {
      token: body.token,
      platform: body.platform,
      environment: body.environment,
      label: typeof body.label === 'string' && body.label.trim() ? body.label : deviceLabel(req.get('user-agent')),
    })
    res.status(201).json({ ok: true, id: row.id })
  } catch (err) {
    if (err instanceof NativePushError) {
      res.status(err.status).json({ error: err.message, code: err.code })
      return
    }
    throw err
  }
})

nativePushRouter.delete('/devices/:id', requireAuth, (req: AuthRequest, res: Response) => {
  const userId = personOnly(req, res)
  if (userId == null) return
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Bad id' })
    return
  }
  if (!revokeDevice(getDb(), id, userId)) {
    res.status(404).json({ error: 'No such phone' })
    return
  }
  res.json({ ok: true })
})
