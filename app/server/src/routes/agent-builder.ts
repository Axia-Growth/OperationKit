/**
 * Agent builder API (L-27 B4, obj 902853), mounted at /api/agent-builder.
 *
 *   GET  /options                 admin in the browser   workspaces + memory folders the form offers
 *   GET  /agents/:slug            admin in the browser   the edit form's fields
 *   POST /agents                  admin in the browser   create an agent from the form
 *   PUT  /agents/:slug            admin in the browser   save the edit form
 *   GET  /agents/:slug/reach      a person in the browser with access to the agent (multiplayer)   live "What it can reach" (read only)
 *
 * "In the browser" = the session cookie. An agent key, a bearer token, a card
 * session and a chat bot are refused on every route here, so none of them gains
 * a way to write an agent definition (the paste route stays as it was). The
 * path is not on the agent-key surface (middleware/agent-key-guard.ts).
 *
 * Create and save go through services/agent-builder.ts, which runs the paste
 * path's own validation and installer. Nothing here grants access to anything.
 */
import { Router, type Response } from 'express'
import { requireAuth, requireBrowserAdmin, requireBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { findAgent } from '../services/agent-chat/engine.js'
import { queueAboutRefresh } from '../services/agent-chat/bot-about.js'
import { logActivity } from '../services/activity-log.js'
import {
  AgentBuilderError,
  agentBuilderOptions,
  agentForEdit,
  createAgentFromForm,
  updateAgentFromForm,
} from '../services/agent-builder.js'
import { agentReachSummary } from '../services/agent-reach.js'
import { agentForUserOr404 } from './agent-chat-access.js'

const router: Router = Router()
router.use(requireAuth)

const adminOnly = requireBrowserAdmin({
  error: 'Only an admin signed in to the app in the browser can create or edit an agent.',
  code: 'admin_browser_only',
})
const personOnly = requireBrowserPerson({
  error: 'Only a person signed in to the app in the browser can see what an agent can reach.',
  code: 'browser_only',
})

function sendError(res: Response, err: unknown): void {
  if (err instanceof AgentBuilderError) {
    res.status(err.status).json({ error: err.message, problems: err.problems, ...(err.code ? { code: err.code } : {}) })
    return
  }
  console.error('[agent-builder]', err instanceof Error ? err.message : err)
  res.status(500).json({ error: 'The agent could not be saved. Nothing was changed.' })
}

/** Same follow-up as the paste route: refresh the About text, and leave one activity line. */
function afterSave(req: AuthRequest, slug: string, action: 'created' | 'updated'): void {
  try {
    const a = findAgent(slug)
    if (a) queueAboutRefresh(a, { force: true, reason: action === 'created' ? 'bot created' : 'bot replaced' })
  } catch (err) {
    console.warn('[agent-builder] About refresh not queued:', err instanceof Error ? err.message : err)
  }
  try {
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: `Agent ${slug} ${action} from the agent form`,
      metadata: { kind: action === 'created' ? 'agent_definition_created' : 'agent_definition_updated', slug, actor: req.user!.username },
    })
  } catch { /* the activity feed is best-effort */ }
}

router.get('/options', adminOnly, (_req: AuthRequest, res) => {
  res.json(agentBuilderOptions())
})

router.get('/agents/:slug', adminOnly, (req: AuthRequest, res) => {
  try {
    res.json(agentForEdit(String(req.params.slug)))
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/agents', adminOnly, (req: AuthRequest, res) => {
  try {
    const result = createAgentFromForm(req.body, { username: req.user!.username })
    afterSave(req, result.slug, 'created')
    res.status(201).json(result)
  } catch (err) {
    sendError(res, err)
  }
})

router.put('/agents/:slug', adminOnly, (req: AuthRequest, res) => {
  try {
    const result = updateAgentFromForm(String(req.params.slug), req.body, { username: req.user!.username })
    afterSave(req, result.slug, 'updated')
    res.json(result)
  } catch (err) {
    sendError(res, err)
  }
})

// Multiplayer agents (obj 903131): the reach summary is agent metadata, so it takes
// the phase 2 guard: viewer or better, or an install admin (who administers every
// agent). No access = the same 404 as an unknown agent. Switch off = unchanged.
router.get('/agents/:slug/reach', personOnly, (req: AuthRequest, res) => {
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  res.json(agentReachSummary(a, { id: req.user!.id, role: req.user!.role }, req.query.workspace))
})

export default router
