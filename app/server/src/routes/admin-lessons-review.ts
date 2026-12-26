/**
 * Weekly lessons review (obj 904921): the admin switch and the Needs you
 * Accept / Dismiss actions. Mounted under /api/admin, so the admin.ts facade
 * already applies requireAuth + requireAdmin: a signed-in admin only. Agent
 * keys, card session tokens and card browser sessions are refused by
 * requireAdmin before this file runs, so a bot can never accept a proposal.
 *
 *   GET  /api/admin/lessons-review                         → { enabled }
 *   PUT  /api/admin/lessons-review                          { enabled: boolean }
 *   GET  /api/admin/lessons-review/proposals?workspace=    → { batches: LessonBatch[] }
 *   POST /api/admin/lessons-review/proposals/:workspace/:id/accept
 *   POST /api/admin/lessons-review/proposals/:workspace/:id/dismiss
 *
 * Accept saves the rule through `recordRule`, authored as the admin who
 * clicked. Dismiss writes no rule.
 */
import { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import {
  LESSONS_REVIEW_SETTING,
  acceptProposal,
  dismissProposal,
  lessonsReviewEnabled,
  listLessonBatches,
} from '../services/lessons-review.js'

const router = Router()

router.get('/lessons-review', (_req: AuthRequest, res) => {
  res.json({ enabled: lessonsReviewEnabled(getDb()) })
})

router.put('/lessons-review', (req: AuthRequest, res) => {
  const { enabled } = (req.body as { enabled?: unknown }) ?? {}
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'body must be { "enabled": true | false }' })
    return
  }
  const db = getDb()
  const before = readSetting(db, LESSONS_REVIEW_SETTING)
  const after = enabled ? '1' : '0'
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(LESSONS_REVIEW_SETTING, after)
  recordSettingChange(db, {
    key: LESSONS_REVIEW_SETTING,
    oldValue: before,
    newValue: after,
    actor: `user:${req.user?.id ?? 'unknown'}`,
    actorUserId: req.user?.id ?? null,
    via: 'PUT /api/admin/lessons-review',
  })
  res.json({ enabled })
})

router.get('/lessons-review/proposals', (req: AuthRequest, res) => {
  const ws = typeof req.query.workspace === 'string' ? req.query.workspace : null
  res.json({ batches: listLessonBatches(getDb(), ws) })
})

router.post('/lessons-review/proposals/:workspace/:id/:action', (req: AuthRequest, res) => {
  const workspace = String(req.params.workspace)
  const id = String(req.params.id)
  const action = String(req.params.action)
  const user = req.user
  if (!user) {
    res.status(401).json({ error: 'Sign in to answer a proposal.' })
    return
  }
  if (action !== 'accept' && action !== 'dismiss') {
    res.status(404).json({ error: 'Unknown action.' })
    return
  }
  const who = { id: user.id, username: user.username }
  const out = action === 'accept' ? acceptProposal(getDb(), workspace, id, who) : dismissProposal(getDb(), workspace, id, who)
  if (!out.ok) {
    res.status(out.status).json({ error: out.error })
    return
  }
  res.json({ ok: true, proposal: out.proposal })
})

export default router
