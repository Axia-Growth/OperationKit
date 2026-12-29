/**
 * The Autonomy Ladder and the secret access switch (obj 902855, L-27 B5).
 *
 *   GET /api/agent-chat/agents/:slug/autonomy?workspace=       the level, the four switches, what each level would change
 *   PUT /api/agent-chat/agents/:slug/autonomy                  {workspace, level, grant_expires_at?}
 *   PUT /api/agent-chat/agents/:slug/secret-access/switch      {workspace, enabled}
 *   GET /api/agent-chat/workspaces/:workspace/secret-matrix    agents by secret NAMES for one workspace (?agent=<slug> = one agent)
 *   PUT /api/agent-chat/workspaces/:workspace/secret-matrix    {slug, name?, grant?, confirm_hosts?, all_secrets?, card_env?}: ONE change from the table (obj 902858)
 *
 * ALL FIVE are for an admin signed in to the app in the browser
 * (`requireBrowserAdmin`): an agent key, a Bearer token, a card session token
 * and the card browser are refused with 403, reads included. A bot can never
 * change its own level, its secret switch, or read the matrix.
 *
 * A level is a name for four existing switches (shared/autonomy-ladder.ts);
 * applying one goes through those switches' own service functions, so their
 * checks and audit rows apply, plus one activity line here. No secret value is
 * read by any route in this file.
 */
import { Router, type Response } from 'express'
import { agentForUserOr404 } from './agent-chat-access.js'
import { AUTONOMY_LEVEL_LABELS, AUTONOMY_SWITCH_LABELS, type AutonomySecretsInfo } from '@operationkit/shared'
import { requireBrowserAdmin, type AuthRequest } from '../middleware/auth.js'
import { findAgent, listAgents } from '../services/agent-chat/engine.js'
import type { ChatAgent } from '../services/agent-chat/agent-defs.js'
import { BotSecretAccessError, saveSecretMatrixChange, secretAccessSummaryForBotRead, setBotSecretsSwitch, workspaceSecretMatrix } from '../services/agent-chat/bot-secret-access.js'
import { FullAccessError } from '../services/agent-chat/bot-full-access.js'
import { HighAgencyError, resyncHighAgencyFor } from '../services/agent-chat/high-agency.js'
import { applyAutonomyLevel, autonomyView, AutonomyError } from '../services/autonomy-ladder.js'
import { DelegationError } from '../services/delegated-approvals.js'
import { logActivity } from '../services/activity-log.js'

const router: Router = Router()

const adminOnly = requireBrowserAdmin({
  error: 'Only an admin signed in to the app in the browser can see or change an agent\'s autonomy level, its secret access, or the secret access table. An agent, an API key or a card session can never change them.',
  code: 'admin_browser_only',
})

/** obj 903028: settings route; an admin or the agent's manager/owner (switch off = as before). */
function agentOr404(req: AuthRequest, res: Response): ChatAgent | null {
  return agentForUserOr404(req, res, 'manager')
}

function fail(res: Response, err: unknown): void {
  if (err instanceof AutonomyError || err instanceof FullAccessError || err instanceof DelegationError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  if (err instanceof BotSecretAccessError || err instanceof HighAgencyError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  throw err
}

/** The secret access switch as the drawer shows it beside the ladder: on/off and counts. Never a name or a value. */
function secretsBeside(a: ChatAgent, workspace: string | null): AutonomySecretsInfo | null {
  if (!workspace) return null
  try {
    const s = secretAccessSummaryForBotRead(a, workspace)
    return { switch: s.secrets_switch, usable_count: s.usable_count, total: s.total_workspace_secrets }
  } catch {
    return null
  }
}

router.get('/agents/:slug/autonomy', adminOnly, (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  res.setHeader('Cache-Control', 'private, no-store')
  try {
    const autonomy = autonomyView(a, req.query.workspace, true)
    res.json({ autonomy, secrets: secretsBeside(a, autonomy.workspace) })
  } catch (err) {
    fail(res, err)
  }
})

router.put('/agents/:slug/autonomy', adminOnly, (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  const body = (req.body ?? {}) as { workspace?: unknown; level?: unknown; grant_expires_at?: unknown }
  try {
    const applied = applyAutonomyLevel(a, body.workspace, body.level, { id: req.user!.id, username: req.user!.username }, { grantExpiresAt: body.grant_expires_at })
    if (applied.applied.length > 0) {
      try {
        logActivity({
          project: 'operationkit',
          workspace: applied.workspace,
          event_type: 'decision',
          title: `${a.name}: autonomy level set to ${AUTONOMY_LEVEL_LABELS[applied.level]} in ${applied.workspace} by ${req.user!.username}`,
          detail: applied.applied.map(c => `${AUTONOMY_SWITCH_LABELS[c.switch]} ${c.to ? 'on' : 'off'}`).join('; '),
          metadata: {
            kind: 'autonomy_level_changed', slug: a.slug, workspace: applied.workspace, level: applied.level,
            before: applied.before, after: applied.after, applied: applied.applied,
            grants_revoked: applied.grants_revoked, grant_created: applied.grant_created, actor: req.user!.username, user_id: req.user!.id,
          },
        })
      } catch { /* each switch wrote its own audit row; the feed line is best-effort */ }
    }
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ applied, autonomy: autonomyView(findAgent(a.slug) ?? a, applied.workspace, true), secrets: secretsBeside(a, applied.workspace) })
  } catch (err) {
    fail(res, err)
  }
})

router.put('/agents/:slug/secret-access/switch', adminOnly, (req: AuthRequest, res) => {
  const a = agentOr404(req, res)
  if (!a) return
  const body = (req.body ?? {}) as { workspace?: unknown; enabled?: unknown }
  try {
    const r = setBotSecretsSwitch(a, body.workspace, body.enabled, { id: req.user!.id, username: req.user!.username })
    if (r.changed) {
      try {
        logActivity({
          project: 'operationkit',
          workspace: r.workspace,
          event_type: 'decision',
          title: `${a.name}: secret access switched ${r.after.enabled ? 'on' : 'off'} in ${r.workspace} by ${req.user!.username}`,
          metadata: { kind: 'bot_secrets_switch_changed', slug: a.slug, workspace: r.workspace, enabled: r.after.enabled, was_default: r.before.is_default, actor: req.user!.username, user_id: req.user!.id },
        })
      } catch { /* the secret access log already has it */ }
    }
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ secrets_switch: r.after, changed: r.changed, workspace: r.workspace, secrets: secretsBeside(a, r.workspace) })
  } catch (err) {
    fail(res, err)
  }
})

router.get('/workspaces/:workspace/secret-matrix', adminOnly, (req: AuthRequest, res) => {
  res.setHeader('Cache-Control', 'private, no-store')
  try {
    const only = typeof req.query.agent === 'string' ? req.query.agent : undefined
    res.json({ matrix: workspaceSecretMatrix(req.params.workspace, listAgents().agents, { only }) })
  } catch (err) {
    fail(res, err)
  }
})

// obj 902858: the table is where one thing is changed. One agent, one change per call.
router.put('/workspaces/:workspace/secret-matrix', adminOnly, (req: AuthRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : ''
  const a = slug ? findAgent(slug) : null
  if (!a) {
    res.status(404).json({ error: `No agent "${slug}" on this install` })
    return
  }
  try {
    const change = saveSecretMatrixChange(a, req.params.workspace, body, { id: req.user!.id, username: req.user!.username })
    const updated = findAgent(a.slug) ?? a
    if (change.saved?.tool_switched_on) {
      try { resyncHighAgencyFor(updated) } catch { /* the wake routine is re-derived at the next resync */ }
    }
    const touched = !!change.card_env || !!(change.saved && (change.saved.added.length || change.saved.changed.length || change.saved.removed.length || change.saved.all_secrets || change.saved.hosts_confirmed.length || change.saved.hosts_cleared.length))
    if (touched) {
      try {
        logActivity({
          project: 'operationkit',
          workspace: change.workspace,
          event_type: 'decision',
          title: `${a.name}: secret access in ${change.workspace} changed from the table by ${req.user!.username}`,
          metadata: { kind: 'secret_matrix_changed', slug: a.slug, workspace: change.workspace, saved: change.saved, card_env: change.card_env, actor: req.user!.username, user_id: req.user!.id },
        })
      } catch { /* the secret access log already has it */ }
    }
    res.setHeader('Cache-Control', 'private, no-store')
    const only = typeof body.only_agent === 'string' ? body.only_agent : undefined
    res.json({ change, matrix: workspaceSecretMatrix(change.workspace, listAgents().agents, { only }) })
  } catch (err) {
    fail(res, err)
  }
})

export default router
