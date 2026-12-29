/**
 * Trial merge rule admin switch (obj 905106, owner decisions #2230 and #2233).
 * Mounted under /api/admin (requireAuth + requireAdmin); every WRITE also needs
 * an admin signed in in the browser (`requireBrowserAdmin`): an agent key, a
 * bearer token or a card session can never switch the rule on or edit its list.
 *
 *   GET /api/admin/trial-merge-rule
 *     → { workspaces: [{ workspace, on, active, expired, by, why, switched_on_at,
 *         ends_at, repos, own_code_repo }], trial_days, recent: audit rows }
 *   PUT /api/admin/trial-merge-rule/:workspace { enabled?, repos? }
 *     enabled true  = a NEW 14-day trial from now (also the renewal)
 *     enabled false = off
 *     repos         = the admin's list of repos (owner/name) whose merges do NOT
 *                     deploy production; empty at first
 *
 * Off by default: nothing seeds a row. Switching it on merges nothing by itself;
 * a merge happens only when a bot asks for its own card's PR and every condition
 * in services/trial-merge-rule.ts holds. It changes no grant and no other switch.
 */
import { Router, type Response } from 'express'
import { requireBrowserAdmin, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { selfRepo } from '../services/auto-deploy.js'
import {
  isTrialRuleWorkspace,
  readTrialRule,
  setTrialRule,
  setTrialRuleRepos,
  TRIAL_RULE_DAYS,
  TRIAL_RULE_WORKSPACES,
} from '../services/trial-merge-rule.js'

const router = Router()

function payload() {
  const db = getDb()
  let recent: unknown[] = []
  try {
    recent = db.prepare(
      `SELECT id, ts, workspace, objective_id, agent_slug, outcome, repo, pr_number, text
         FROM decision_policy_audit WHERE action = 'trial_merge_rule' ORDER BY id DESC LIMIT 20`,
    ).all()
  } catch {
    recent = []
  }
  return {
    trial_days: TRIAL_RULE_DAYS,
    own_code_repo: selfRepo() || null,
    workspaces: TRIAL_RULE_WORKSPACES.map(ws => readTrialRule(db, ws)),
    recent,
  }
}

router.get('/trial-merge-rule', (_req: AuthRequest, res: Response) => {
  res.json(payload())
})

router.put('/trial-merge-rule/:workspace', requireBrowserAdmin, (req: AuthRequest, res: Response) => {
  const workspace = String(req.params.workspace ?? '').trim()
  if (!isTrialRuleWorkspace(workspace)) {
    res.status(404).json({ error: `The trial merge rule exists only for: ${TRIAL_RULE_WORKSPACES.join(', ')}.`, code: 'not_a_trial_workspace' })
    return
  }
  const body = (req.body ?? {}) as { enabled?: unknown; repos?: unknown }
  const hasEnabled = 'enabled' in body
  const hasRepos = 'repos' in body
  if (!hasEnabled && !hasRepos) {
    res.status(400).json({ error: 'nothing to change: send enabled or repos' })
    return
  }
  if (hasEnabled && typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return
  }
  if (hasRepos && typeof body.repos !== 'string' && !(Array.isArray(body.repos) && body.repos.every(r => typeof r === 'string'))) {
    res.status(400).json({ error: 'repos must be text or a list of owner/name' })
    return
  }
  const db = getDb()
  const actor = { userId: req.user!.id, username: req.user!.username }
  if (hasRepos) {
    const text = Array.isArray(body.repos) ? (body.repos as string[]).join('\n') : String(body.repos)
    const tokens = text.split(/[\s,;]+/).filter(Boolean)
    // Validate before any write: one bad entry saves nothing.
    const { rejected } = previewRepos(tokens)
    if (rejected.length) {
      res.status(400).json({ error: `Not a repo in owner/name form: ${rejected.slice(0, 5).join(', ')}. Nothing was saved.`, code: 'bad_repo' })
      return
    }
    setTrialRuleRepos(db, workspace, text, actor)
  }
  if (hasEnabled) setTrialRule(db, workspace, body.enabled as boolean, actor)
  res.json(payload())
})

function previewRepos(tokens: string[]): { rejected: string[] } {
  return { rejected: tokens.filter(t => !/^(https?:\/\/github\.com\/)?[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*?(\.git)?\/?$/.test(t)) }
}

export default router
