/**
 * Production deps for an AI review request (obj 901381, obj 902256): spawn /
 * stop the reviewer and read the PR's state and head through GitHub.
 *
 * Moved out of routes/internal-ai-review.ts (obj 902489, audit F25) so services
 * (review-head, the Full access `card_request_review` tool) and routes share it
 * without a service importing a route module.
 */
import { getDb } from '../db/index.js'
import type { RequestReviewDeps } from './ai-review-backfill.js'
import { repoForObjective } from './objective-prs.js'
import { parsePrNumberFromUrl } from './pr-url.js'
import type { Objective } from '@operationkit/shared'

/** Production deps, loaded lazily so importing this module (or the router) never pulls in the spawn stack. */
export function defaultAiReviewDeps(): RequestReviewDeps {
  return {
    spawnReviewer: async (o: Objective) => (await import('./session-manager.js')).spawnReviewerSession(o),
    stopSession: async (sid: string) => { await (await import('./session-manager.js')).stopSession(sid) },
    prState: async (o: Objective) => {
      const repo = repoForObjective(getDb(), o)
      const n = o.pr_number ?? parsePrNumberFromUrl(o.pr_url)
      if (!repo || !n) return null
      const { realGhExec } = await import('./files-touched.js')
      const out = await realGhExec(['pr', 'view', String(n), '--repo', repo, '--json', 'state', '-q', '.state'])
      return out.trim() || null
    },
    // obj 902256: the PR's current head, so a verdict stored for an older commit
    // can be re-reviewed (and a re-request of the same commit refused).
    prHead: async (o: Objective) => {
      const repo = repoForObjective(getDb(), o)
      const n = o.pr_number ?? parsePrNumberFromUrl(o.pr_url)
      if (!repo || !n) return null
      const { fetchPrHeadSha } = await import('./review-head.js')
      const { defaultExec } = await import('./ci-green-gate-github.js')
      return fetchPrHeadSha(repo, Number(n), defaultExec)
    },
  }
}
