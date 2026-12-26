/**
 * Admin switch for the High Agency idle-wake skip (L-51 / obj 904788, this
 * route added by obj 904851). Mounted under /api/admin, so the admin.ts
 * facade already applies requireAuth + requireAdmin — admin role only; agent
 * keys and session tokens are rejected by requireAdmin before this file runs.
 *
 *   GET /api/admin/high-agency-idle-skip        → { enabled: boolean }
 *   PUT /api/admin/high-agency-idle-skip         { enabled: boolean }
 *
 * Writes `settings.high_agency_skip_idle_wakes_enabled` ('1' on; off = '0' or
 * no row — see `highAgencyIdleSkipEnabled` in services/high-agency-idle-skip.ts,
 * which this route does not change). Every change is recorded with
 * `recordSettingChange`, same as the queue auto-start kill switch
 * (PATCH /api/internal/routines/settings).
 */
import { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { HIGH_AGENCY_IDLE_SKIP_SETTING, highAgencyIdleSkipEnabled } from '../services/high-agency-idle-skip.js'

const router = Router()

router.get('/high-agency-idle-skip', (_req: AuthRequest, res) => {
  res.json({ enabled: highAgencyIdleSkipEnabled(getDb()) })
})

router.put('/high-agency-idle-skip', (req: AuthRequest, res) => {
  const { enabled } = (req.body as { enabled?: unknown }) ?? {}
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'body must be { "enabled": true | false }' })
    return
  }
  const db = getDb()
  const before = readSetting(db, HIGH_AGENCY_IDLE_SKIP_SETTING)
  const after = enabled ? '1' : '0'
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(HIGH_AGENCY_IDLE_SKIP_SETTING, after)
  recordSettingChange(db, {
    key: HIGH_AGENCY_IDLE_SKIP_SETTING,
    oldValue: before,
    newValue: after,
    actor: `user:${req.user?.id ?? 'unknown'}`,
    actorUserId: req.user?.id ?? null,
    via: 'PUT /api/admin/high-agency-idle-skip',
  })
  console.log(`[high-agency-idle-skip] setting ${enabled ? 'ENABLED' : 'disabled'} by user ${req.user?.id ?? '?'}`)
  res.json({ enabled })
})

export default router
