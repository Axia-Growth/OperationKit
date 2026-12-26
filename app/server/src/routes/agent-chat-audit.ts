/**
 * Multiplayer agents phase 9 (obj 903028, spec §6.6, §5.6): a chat agent's
 * Activity (audit log) and its own secrets, by name only.
 *
 *   GET    /agents/:slug/audit?actor&event&since&until&before_id&limit   manager (admins: metadata)
 *   GET    /agents/:slug/agent-secrets                                     manager: names only
 *   PUT    /agents/:slug/agent-secrets/:name  { value }                   manager, browser: set / replace (write-only)
 *   DELETE /agents/:slug/agent-secrets/:name                               manager, browser
 *
 * Switch off = the missing-agent 404 for every route (nothing read or written).
 * No response ever carries a secret value.
 */
import { Router, type Response } from 'express'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { agentForUserOr404 } from './agent-chat-access.js'
import { AgentAccessError, multiplayerAgentsEnabled } from '../services/agent-chat/agent-access.js'
import {
  agentSecretNames,
  deleteAgentOwnSecret,
  listAgentAudit,
  parseAuditFilters,
  setAgentOwnSecret,
} from '../services/agent-chat/agent-team-admin.js'

const router: Router = Router()

function notFound(req: AuthRequest, res: Response): void {
  res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof AgentAccessError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  console.error('[agent-chat-audit]', err instanceof Error ? err.message : err)
  res.status(500).json({ error: 'Something went wrong.' })
}

function agentFor(req: AuthRequest, res: Response) {
  if (!multiplayerAgentsEnabled()) { notFound(req, res); return null }
  return agentForUserOr404(req, res, 'manager', { metadataOnly: true })
}

function browserOnly(req: AuthRequest, res: Response): boolean {
  if (isBrowserPerson(req)) return true
  res.status(403).json({ error: 'Only a person signed in in the browser can change an agent\'s secrets.', code: 'browser_only' })
  return false
}

router.get('/agents/:slug/audit', (req: AuthRequest, res) => {
  const a = agentFor(req, res)
  if (!a) return
  try {
    res.json(listAgentAudit(a.slug, parseAuditFilters(req.query as Record<string, unknown>)))
  } catch (err) { sendError(res, err) }
})

router.get('/agents/:slug/agent-secrets', (req: AuthRequest, res) => {
  const a = agentFor(req, res)
  if (!a) return
  try { res.json({ secrets: agentSecretNames(a.slug) }) } catch (err) { sendError(res, err) }
})

router.put('/agents/:slug/agent-secrets/:name', (req: AuthRequest, res) => {
  // Switch off = the missing-agent 404 for every caller, a Bearer token included (obj 903501, review F2).
  if (!multiplayerAgentsEnabled()) { notFound(req, res); return }
  if (!browserOnly(req, res)) return
  const a = agentFor(req, res)
  if (!a) return
  try { res.json({ secrets: setAgentOwnSecret(a.slug, req.params.name, req.body?.value, req.user!.id) }) } catch (err) { sendError(res, err) }
})

router.delete('/agents/:slug/agent-secrets/:name', (req: AuthRequest, res) => {
  // Switch off = the missing-agent 404 for every caller, a Bearer token included (obj 903501, review F2).
  if (!multiplayerAgentsEnabled()) { notFound(req, res); return }
  if (!browserOnly(req, res)) return
  const a = agentFor(req, res)
  if (!a) return
  try { res.json({ secrets: deleteAgentOwnSecret(a.slug, req.params.name, req.user!.id) }) } catch (err) { sendError(res, err) }
})

export default router
