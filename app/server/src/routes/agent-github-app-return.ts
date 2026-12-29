/**
 * GitHub's way back after making or installing a Team agent's GitHub App
 * (obj 903028, multiplayer phase 8, spec §9.2 B).
 *
 *   GET /api/agent-github-app/created?code&state
 *   GET /api/agent-github-app/installed?installation_id&state
 *
 * Deliberately NOT behind requireAuth: the session cookie is SameSite=Strict and
 * does not come along on a redirect from github.com. These routes store NOTHING
 * and call nothing: they check the state's signature, then forward the browser to
 * that agent's Identity tab with the values, where the person's own signed-in
 * page finishes the step (`POST /api/agent-chat/agents/:slug/identity/github/app/*`,
 * which re-checks the state against that person and their manager level).
 */
import { Router, type Request, type Response } from 'express'
import { agentOfAppState } from '../services/agent-chat/agent-github-app.js'
import { multiplayerAgentsEnabled } from '../services/agent-chat/agent-access.js'

const router: Router = Router()

// Switch off: these routes do not exist. Fall through to the app's normal 404,
// the same answer as any unknown route (obj 903324, review F2).
router.use((_req, _res, next) => (multiplayerAgentsEnabled() ? next() : next('router')))

function forward(res: Response, slug: string | null, params: Record<string, string>): void {
  if (!slug) {
    res.redirect(302, '/chat?github_app=expired')
    return
  }
  const q = new URLSearchParams({ view: 'setup', section: 'identity', ...params })
  res.redirect(302, `/chat/${encodeURIComponent(slug)}?${q.toString()}`)
}

const one = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 2000) : '')

router.get('/created', (req: Request, res: Response) => {
  const state = one(req.query.state)
  forward(res, agentOfAppState(state), { gh_app_code: one(req.query.code), gh_app_state: state })
})

router.get('/installed', (req: Request, res: Response) => {
  const state = one(req.query.state)
  forward(res, agentOfAppState(state), { gh_app_installation: one(req.query.installation_id), gh_app_state: state })
})

export default router
