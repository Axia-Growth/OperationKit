/**
 * A Team agent's own identity: its mailbox (obj 903028, multiplayer phase 6, spec §9.1).
 *
 *   GET    /agents/:slug/identity          manager / owner / admin: setup status + checks
 *   PUT    /agents/:slug/identity/email    { email }   step 1: the mailbox address
 *   POST   /agents/:slug/identity/google/connect       step 2: { auth_url } (Google sign-in as that mailbox)
 *   POST   /agents/:slug/identity/check                re-run the live checks
 *   DELETE /agents/:slug/identity                      revoke at Google, forget the address
 *   PUT    /agents/:slug/identity/github  { token, expected_login? }  phase 8: the machine account's token
 *   POST   /agents/:slug/identity/github/check         live GitHub checks (login, repos, expiry)
 *   DELETE /agents/:slug/identity/github               forget the GitHub token (or app)
 *   POST   /agents/:slug/identity/github/app  { org }  option B: { post_url, manifest } for the browser to POST to GitHub
 *   POST   /agents/:slug/identity/github/app/created   { code, state }  finish making the app (after GitHub's return hop)
 *   POST   /agents/:slug/identity/github/app/installed { installation_id, state }  record the installation
 *
 * Every response carries `github` (phase 8, `agentGithubStatus`): login and the
 * token's last 4 only.
 *
 * Step 3 is the existing Google callback (`routes/user-google.ts`), which stores
 * the grant only when the account that signed in is exactly the address from
 * step 1 (`checkIdentityCallback`).
 *
 * Every route needs manager level (an install admin passes, as for every agent
 * setting), the writes a person signed in in the browser and the switch on.
 * Switch off: the read is the missing-agent 404, the writes 409 `multiplayer_disabled`.
 * Responses carry addresses and states only, never a token.
 */
import { Router, type Response } from 'express'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { asyncHandler } from '../lib/async-handler.js'
import { agentForUserOr404 } from './agent-chat-access.js'
import { AgentAccessError, multiplayerAgentsEnabled } from '../services/agent-chat/agent-access.js'
import {
  agentIdentityConnectUrl,
  agentIdentityStatus,
  checkAgentIdentity,
  removeAgentIdentity,
  setAgentIdentityEmail,
} from '../services/agent-chat/agent-identity.js'
import {
  agentGithubStatus,
  checkAgentGithub,
  removeAgentGithub,
  setAgentGithubToken,
  type AgentGithubStatus,
} from '../services/agent-chat/agent-github-identity.js'
import { finishAgentGithubAppCreate, finishAgentGithubAppInstall, startAgentGithubApp } from '../services/agent-chat/agent-github-app.js'

const router: Router = Router()

function guardWrite(req: AuthRequest, res: Response): boolean {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only a person signed in in the browser can set up an agent\'s identity.', code: 'browser_only' })
    return false
  }
  if (!multiplayerAgentsEnabled()) {
    res.status(409).json({ error: 'Team agents are not switched on for this install yet.', code: 'multiplayer_disabled' })
    return false
  }
  return true
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof AgentAccessError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  console.error('[agent-identity] failed:', err instanceof Error ? err.message : err)
  res.status(500).json({ error: 'That did not work. Try again.' })
}

/** The mailbox status plus the GitHub part (phase 8). `github` may be a live check result. */
function withGithub<T extends object>(slug: string, status: T, github?: AgentGithubStatus): T & { github: AgentGithubStatus } {
  return { ...status, github: github ?? agentGithubStatus(slug) }
}

/** Where the browser lands after the Google round-trip: this agent's Identity tab. */
function identityReturnPath(slug: string): string {
  return `/chat/${encodeURIComponent(slug)}?view=setup&section=identity`
}

router.get('/agents/:slug/identity', (req: AuthRequest, res) => {
  // Switch off: the route does not exist yet (same missing-agent 404 as the
  // members and team reads), before any lookup, so nothing is read or written.
  if (!multiplayerAgentsEnabled()) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return
  }
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  res.json(withGithub(a.slug, agentIdentityStatus(a.slug)))
})

router.put('/agents/:slug/identity/email', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(withGithub(a.slug, setAgentIdentityEmail(a.slug, req.body?.email, req.user!.id)))
  } catch (err) { sendError(res, err) }
})

router.post('/agents/:slug/identity/google/connect', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json({ auth_url: agentIdentityConnectUrl(a.slug, identityReturnPath(a.slug)) })
  } catch (err) { sendError(res, err) }
})

router.post('/agents/:slug/identity/check', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(withGithub(a.slug, await checkAgentIdentity(a.slug)))
  } catch (err) { sendError(res, err) }
}))

router.delete('/agents/:slug/identity', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(withGithub(a.slug, await removeAgentIdentity(a.slug, req.user!.id)))
  } catch (err) { sendError(res, err) }
}))

router.put('/agents/:slug/identity/github', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    const github = await setAgentGithubToken(a.slug, req.body?.token, req.body?.expected_login, req.user!.id)
    res.json(withGithub(a.slug, agentIdentityStatus(a.slug), github))
  } catch (err) { sendError(res, err) }
}))

router.post('/agents/:slug/identity/github/check', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(withGithub(a.slug, agentIdentityStatus(a.slug), await checkAgentGithub(a.slug)))
  } catch (err) { sendError(res, err) }
}))

router.delete('/agents/:slug/identity/github', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(withGithub(a.slug, agentIdentityStatus(a.slug), removeAgentGithub(a.slug, req.user!.id)))
  } catch (err) { sendError(res, err) }
})

router.post('/agents/:slug/identity/github/app', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    res.json(startAgentGithubApp(a.slug, req.body?.org, req.user!.id))
  } catch (err) { sendError(res, err) }
})

router.post('/agents/:slug/identity/github/app/created', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    const r = await finishAgentGithubAppCreate(a.slug, req.body?.code, req.body?.state, req.user!.id)
    res.json({ ...withGithub(a.slug, agentIdentityStatus(a.slug)), install_url: r.install_url })
  } catch (err) { sendError(res, err) }
}))

router.post('/agents/:slug/identity/github/app/installed', asyncHandler(async (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  try {
    await finishAgentGithubAppInstall(a.slug, req.body?.installation_id, req.body?.state, req.user!.id)
    res.json(withGithub(a.slug, agentIdentityStatus(a.slug)))
  } catch (err) { sendError(res, err) }
}))

export default router
