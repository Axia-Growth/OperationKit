/**
 * Linear intake routes (issue 21).
 *
 *   POST   /api/webhooks/linear/:workspace   Linear posts Issue events here. Mounted with
 *                                            express.raw so the signature is checked on
 *                                            the exact bytes Linear signed.
 *   GET    /api/linear-intake/routes         team → workspace routes (admin)
 *   POST   /api/linear-intake/routes         create one (admin, browser cookie)
 *   DELETE /api/linear-intake/routes/:id     switch one off (admin, browser cookie)
 *   GET    /api/linear-intake/settings       the switch and the hourly cap (admin)
 *   PUT    /api/linear-intake/settings       { enabled?, max_cards_per_hour? } (admin, browser cookie)
 *
 * The webhook answers 200 as soon as the delivery is verified, then reads the
 * issue from Linear and files or updates the card in the background, so a slow
 * Linear API never makes Linear retry. Nothing here starts a session: queue
 * auto-start does, in workspaces where it is switched on.
 * Docs: docs/wiki/Linear-Intake.md.
 */
import { Router, type Request, type Response } from 'express'
import { getDb } from '../db/index.js'
import { isBrowserAdmin, requireAuth, type AuthRequest } from '../middleware/auth.js'
import { workspaceExists } from '../services/workspaces.js'
import { getSecretValue } from '../services/secrets-store.js'
import { defaultAgentForWorkspace } from '../services/objectives-helpers.js'
import { broadcast } from '../ws/index.js'
import {
  API_KEY_KEY,
  WEBHOOK_SECRET_KEY,
  createLinearRoute,
  disableLinearRoute,
  fetchLinearIssue,
  handleLinearIssue,
  isFresh,
  listLinearRoutes,
  linearIntakeEnabled,
  markDelivery,
  maxCardsPerHour,
  setLinearIntakeSettings,
  verifyLinearSignature,
} from '../services/linear-intake.js'

const PROJECT_RE = /^[A-Za-z0-9._-]{1,100}$/
const TEAM_KEY_RE = /^[A-Za-z0-9]{1,20}$/

function rawBody(req: Request): Buffer {
  const b = req.body as unknown
  if (Buffer.isBuffer(b)) return b
  if (typeof b === 'string') return Buffer.from(b, 'utf8')
  // A JSON parser mounted upstream by mistake: re-serialising makes the signature fail, the safe outcome.
  return Buffer.from(b ? JSON.stringify(b) : '', 'utf8')
}

function workspaceSecret(workspace: string, key: string): string | null {
  try {
    return getSecretValue({ scopeType: 'workspace', workspace }, key)
  } catch {
    return null
  }
}

function broadcastCards(ids: number[]): void {
  const db = getDb()
  for (const id of ids) {
    try {
      const obj = db.prepare('SELECT * FROM objectives WHERE id = ?').get(id)
      if (obj) broadcast({ type: 'objective_updated', payload: obj as never })
    } catch {
      /* broadcast is best effort */
    }
  }
}

/** Read the issue from Linear and file or update its card. Never throws. */
export async function processLinearIssueEvent(workspace: string, issueId: string): Promise<void> {
  const apiKey = workspaceSecret(workspace, API_KEY_KEY)
  if (!apiKey) {
    console.warn(`[linear-intake] ${workspace}: ${API_KEY_KEY} is not set at workspace scope; cannot read the issue`)
    return
  }
  try {
    const issue = await fetchLinearIssue(apiKey, issueId)
    if (!issue) return
    const result = handleLinearIssue(getDb(), workspace, issue, { agentContext: defaultAgentForWorkspace(workspace) })
    if (result.reason) console.log(`[linear-intake] ${workspace} ${issue.identifier}: ${result.outcome} (${result.reason})`)
    broadcastCards(result.changed)
  } catch (err) {
    console.warn(`[linear-intake] ${workspace}: could not handle issue ${issueId}:`, err instanceof Error ? err.message : err)
  }
}

export const linearWebhookRouter: Router = Router()

// POST /api/webhooks/linear/:workspace
linearWebhookRouter.post('/:workspace', (req: Request, res: Response) => {
  const workspace = String(req.params.workspace)
  if (!workspaceExists(workspace)) {
    res.status(404).json({ ok: false, error: 'unknown workspace' })
    return
  }
  const secret = workspaceSecret(workspace, WEBHOOK_SECRET_KEY)
  if (!secret) {
    res.status(503).json({ ok: false, error: `webhook secret not configured (${WEBHOOK_SECRET_KEY} at workspace scope)` })
    return
  }
  const body = rawBody(req)
  if (!verifyLinearSignature(body, req.header('linear-signature'), secret)) {
    res.status(401).json({ ok: false, error: 'invalid signature' })
    return
  }
  let payload: { type?: unknown; action?: unknown; data?: { id?: unknown } | null; webhookTimestamp?: unknown }
  try {
    payload = JSON.parse(body.toString('utf8'))
  } catch {
    res.status(400).json({ ok: false, error: 'body is not JSON' })
    return
  }
  if (!isFresh(payload)) {
    res.status(401).json({ ok: false, error: 'stale or missing webhookTimestamp' })
    return
  }
  if (!markDelivery(getDb(), workspace, req.header('linear-delivery'))) {
    res.status(200).json({ ok: true, duplicate: true })
    return
  }
  const issueId = payload.type === 'Issue' && payload.action !== 'remove' && typeof payload.data?.id === 'string' ? payload.data.id : null
  res.status(200).json({ ok: true, handled: !!issueId })
  if (issueId) void processLinearIssueEvent(workspace, issueId)
})

export const linearIntakeRouter: Router = Router()

function adminOnly(req: AuthRequest, res: Response, browser: boolean): boolean {
  const ok = browser ? isBrowserAdmin(req) : req.user?.role === 'admin' && !req.agentKey && !req.sessionFile && !req.cardBrowser
  if (!ok) res.status(403).json({ error: browser ? 'Only an admin signed in to the app in the browser can change Linear routes.' : 'Admins only.', code: browser ? 'admin_browser_only' : undefined })
  return ok
}

// GET /api/linear-intake/routes?workspace=
linearIntakeRouter.get('/routes', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminOnly(req, res, false)) return
  const ws = typeof req.query.workspace === 'string' && req.query.workspace ? req.query.workspace : null
  res.json({ routes: listLinearRoutes(getDb(), ws) })
})

// POST /api/linear-intake/routes { workspace, team_key, project?, linear_project_id?, start_state?, hold_label? }
linearIntakeRouter.post('/routes', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminOnly(req, res, true)) return
  const body = (req.body ?? {}) as Record<string, unknown>
  const str = (k: string): string | null => (typeof body[k] === 'string' && (body[k] as string).trim() ? (body[k] as string).trim() : null)
  const workspace = str('workspace')
  const teamKey = str('team_key')
  const project = str('project')
  if (!workspace || !workspaceExists(workspace)) {
    res.status(400).json({ error: 'workspace is required and must exist.' })
    return
  }
  if (!teamKey || !TEAM_KEY_RE.test(teamKey)) {
    res.status(400).json({ error: 'team_key is required: the Linear team key, for example "KUM".' })
    return
  }
  if (project && !PROJECT_RE.test(project)) {
    res.status(400).json({ error: 'project must be letters, digits, dot, dash or underscore.' })
    return
  }
  const route = createLinearRoute(getDb(), {
    workspace,
    project,
    teamKey,
    linearProjectId: str('linear_project_id'),
    startState: str('start_state'),
    holdLabel: str('hold_label'),
    createdBy: req.user?.id ?? null,
  })
  res.status(201).json({
    route,
    webhook_path: `/api/webhooks/linear/${workspace}`,
    note: `In Linear, add a webhook for Issues pointing at this path, then save its signing secret as ${WEBHOOK_SECRET_KEY} and a Linear API key as ${API_KEY_KEY}, both at workspace scope. Switch on settings.linear_intake_enabled and queue auto-start for this workspace.`,
  })
})

// DELETE /api/linear-intake/routes/:id
linearIntakeRouter.delete('/routes/:id', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminOnly(req, res, true)) return
  const id = parseInt(String(req.params.id), 10)
  if (!Number.isFinite(id) || !disableLinearRoute(getDb(), id)) {
    res.status(404).json({ error: 'Route not found or already off' })
    return
  }
  res.json({ ok: true })
})

// GET /api/linear-intake/settings
linearIntakeRouter.get('/settings', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminOnly(req, res, false)) return
  const db = getDb()
  res.json({ enabled: linearIntakeEnabled(db), max_cards_per_hour: maxCardsPerHour(db) })
})

// PUT /api/linear-intake/settings { enabled?: boolean, max_cards_per_hour?: number }
linearIntakeRouter.put('/settings', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminOnly(req, res, true)) return
  const body = (req.body ?? {}) as Record<string, unknown>
  const patch: { enabled?: boolean; maxCardsPerHour?: number } = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be true or false.' })
      return
    }
    patch.enabled = body.enabled
  }
  if (body.max_cards_per_hour !== undefined) {
    const n = Number(body.max_cards_per_hour)
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      res.status(400).json({ error: 'max_cards_per_hour must be a whole number from 1 to 500.' })
      return
    }
    patch.maxCardsPerHour = n
  }
  res.json(setLinearIntakeSettings(getDb(), patch))
})
