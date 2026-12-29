/**
 * Automations → System → Shared allowance (obj 904959), right under Queue auto-start.
 * Mounted under /api/admin, so the admin.ts facade already applies requireAuth +
 * requireAdmin (admin role only; agent keys are rejected). Admin-only on the
 * server, not just hidden on screen.
 *
 *   GET /api/admin/shared-allowance  → the two allowances, the urgent reserve, and what
 *                                       each bot and each goal has used in the window
 *   PUT /api/admin/shared-allowance  { per_goal?, per_bot?, urgent_reserve? }  (null = back to default)
 */
import { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import {
  ALLOWANCE_PER_BOT_SETTING, ALLOWANCE_PER_GOAL_SETTING, ALLOWANCE_SETTING_MAX, URGENT_RESERVE_SETTING, allowanceUsageView,
} from '../services/shared-allowance.js'
import { URGENCY_RULE } from '../services/urgency-rule.js'

const router = Router()

const FIELDS = [
  { field: 'per_goal', key: ALLOWANCE_PER_GOAL_SETTING, min: 1 },
  { field: 'per_bot', key: ALLOWANCE_PER_BOT_SETTING, min: 1 },
  { field: 'urgent_reserve', key: URGENT_RESERVE_SETTING, min: 0 },
] as const

function view() {
  return { ...allowanceUsageView(getDb()), urgency_rule: URGENCY_RULE }
}

router.get('/shared-allowance', (_req, res) => {
  res.json(view())
})

router.put('/shared-allowance', (req: AuthRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const changes: { key: string; value: number | null }[] = []
  for (const f of FIELDS) {
    if (!(f.field in body)) continue
    const raw = body[f.field]
    if (raw === null) { changes.push({ key: f.key, value: null }); continue }
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < f.min || raw > ALLOWANCE_SETTING_MAX) {
      res.status(400).json({ error: `${f.field} must be null (default) or a whole number from ${f.min} to ${ALLOWANCE_SETTING_MAX}` })
      return
    }
    changes.push({ key: f.key, value: raw })
  }
  if (changes.length === 0) {
    res.status(400).json({ error: 'give per_goal, per_bot or urgent_reserve' })
    return
  }
  const db = getDb()
  for (const c of changes) {
    const before = readSetting(db, c.key) ?? null
    const after = c.value === null ? null : String(c.value)
    if (after === null) db.prepare('DELETE FROM settings WHERE key = ?').run(c.key)
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(c.key, after)
    recordSettingChange(db, { key: c.key, oldValue: before, newValue: after, workspace: null, actor: `user:${req.user?.id ?? 'unknown'}`, actorUserId: req.user?.id ?? null, via: 'PUT /api/admin/shared-allowance' })
  }
  console.log(`[shared-allowance] settings changed by user ${req.user?.id ?? '?'}: ${changes.map(c => `${c.key}=${c.value ?? 'default'}`).join(', ')}`)
  res.json(view())
})

export default router
