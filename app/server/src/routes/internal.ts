import { Router } from 'express'
import { registerInternalDeployRoutes } from './internal-deploy.js'
import { registerInternalProgressRoutes } from './internal-progress.js'
import { registerInternalMemoryRoutes } from './internal-memory.js'
import { registerInternalLoopRoutes } from './internal-loop.js'
import { registerInternalLoopWakeRoutes } from './internal-loop-wake.js'
import { registerInternalMemoryLogRoutes } from './memory.js'
import { registerInternalHermesRoutes } from './internal-hermes.js'
import { registerInternalCreateRoutes } from './internal-create.js'
import { registerInternalPreviewRoutes } from './internal-preview.js'
import { registerInternalGmailRoutes } from './internal-gmail.js'
import { registerInternalReposRoutes } from './internal-repos.js'
import { registerInternalFullAccessRoutes } from './internal-full-access.js'
import { registerInternalDeployRecordsRoutes } from './internal-deploy-records.js'
import { requireInternalSecret } from '../middleware/internal-secret.js'
import { runDevFeedbackBridge, devFeedbackInstances } from '../services/dev-feedback-bridge.js'

const router = Router()

registerInternalDeployRoutes(router)
registerInternalCreateRoutes(router)
registerInternalPreviewRoutes(router)
registerInternalProgressRoutes(router)
registerInternalGmailRoutes(router)
// obj 900955: a sandboxed card writes ARTIFACT.md / scratch / live files here (own session token only).
registerInternalMemoryRoutes(router)
registerInternalLoopRoutes(router) // obj 902221: a worker reads its card's loop
registerInternalLoopWakeRoutes(router) // obj 902224: a High Agency wake works the loops its bot owns
registerInternalMemoryLogRoutes(router)
registerInternalHermesRoutes(router)
registerInternalReposRoutes(router)
// obj 900972: what a card session of a Full access bot may do (session token only).
registerInternalFullAccessRoutes(router)
// obj 905241, loop L-57: a High Agency wake in the install's own-code workspace reads dev_ops_deploys.
registerInternalDeployRecordsRoutes(router)

// Manual trigger for the dev_feedback ↔ CC-objective bridge (obj 711117 W4;
// multi-workspace obj 712905).
// POST /api/internal/dev-feedback-bridge/run[?workspace=<slug>] —
// runs both passes immediately for every instance (or just the named one) and
// returns the summary plus per-instance results (ran | skipped | error).
// 500 if any instance errored, 400 on an unknown workspace. Protected by
// INTERNAL_API_SECRET.
router.post('/dev-feedback-bridge/run', async (req, res) => {
  if (!requireInternalSecret(req, res)) return
  const workspace = typeof req.query.workspace === 'string' && req.query.workspace ? req.query.workspace : undefined
  const instances = devFeedbackInstances()
  if (workspace && !instances.some((i) => i.workspace === workspace)) {
    res.status(400).json({ ok: false, error: `unknown workspace '${workspace}'`, known: instances.map((i) => i.workspace) })
    return
  }
  try {
    const result = await runDevFeedbackBridge(process.env, { workspace, instances })
    res.status(result.ok ? 200 : 500).json(result)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[dev-feedback-bridge] manual trigger error:', err)
    res.status(500).json({ ok: false, error: message })
  }
})

export default router
