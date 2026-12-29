/**
 * Read-only deploy records for a High Agency wake (obj 905241, loop L-57).
 *
 *   GET /api/internal/deploy-records[?limit=20]
 *
 * Why this exists: every hourly wake of Operation Kit Dev needs to answer
 * "did the merge that just landed leave a deploy record?" (L-57), but the
 * ONLY existing reads of `dev_ops_deploys` are `GET /api/admin/deploy-status`
 * (cookie-admin only — a wake's `X-CC-Session-Token` gets 401) and the chat
 * tool `dev_deploy_status` (a live browser chat turn only, not a card wake).
 * A jailed wake has neither, so every wake since 2026-12-27 logged "deploy
 * list not read".
 *
 * This route is the missing read. It is gated entirely by
 * `lib/high-agency-wake-scope.ts`'s `wake_deploy_records` scope (added there,
 * not here): a sandboxed peer reaches this handler at all only when
 * `internalApiGate` → `authorizeCardSessionRequest` already proved it is a
 * genuine High Agency wake AND `wakeMayReadDeployRecords` says its workspace
 * owns the install's own code repo: `selfRepo()`, or (obj 905250) the origin
 * of the checkout the server runs from, for an install whose deploy setting
 * still holds the shipped placeholder. That second source is used by this
 * read-only route only; no deploy or merge rule reads it.
 * The check below is defense in depth (the same pattern every other wake
 * route in `routes/internal-loop-wake.ts` / `routes/internal-supervisor.ts`
 * uses): a non-sandboxed caller (localhost or `X-Internal-Secret`) is
 * unaffected and reads board-wide, same as every other internal route.
 *
 * Deploy records carry no secret values — `detail` is free text written by
 * `services/auto-deploy.ts` / `services/dev-ops/deploy.ts` from deploy
 * tooling output, never a credential. It can name directories of the host,
 * though, so the reply carries `detail` with host paths replaced by `[path]`
 * and cut to DETAIL_MAX characters (obj 905250). The table is not changed.
 */
import { Router } from 'express'
import { getDb } from '../db/index.js'
import { sandboxCallerOf, sandboxWakeOf, withSandboxCardGuard } from '../lib/card-session-scope.js'
import { wakeMayReadDeployRecords } from '../lib/high-agency-wake-scope.js'
import { buildCommit } from '../lib/build-info.js'

export interface DeployRecordRow {
  id: number
  status: string
  step: string | null
  from_sha: string | null
  to_sha: string | null
  detail: string | null
  created_at: string
  finished_at: string | null
}

/** Longest `detail` the reply carries (the column holds up to 4000 characters). */
export const DETAIL_MAX = 500

// An absolute path of two or more segments ("/home/x/app", "/tmp/cc-deploy.lock"),
// a home-relative one ("~/projects/x"), a lone well-known root ("/home", "/tmp"),
// or a Windows drive path. The look-behind keeps URL paths ("https://host/a/b")
// and relative "owner/repo" slugs out of it.
const HOST_PATH = new RegExp(
  [
    String.raw`(?<![\w:/.~-])~?/[\w.@+~-]+(?:/[\w.@+~-]+)+/?`,
    String.raw`(?<![\w:/.~-])~/[\w.@+~-]+/?`,
    String.raw`(?<![\w:/.~-])/(?:home|root|Users|tmp|var|opt|srv|etc|mnt|usr|workspace)(?![\w/.-])`,
    String.raw`(?<![\w])[A-Za-z]:\\[^\s'"<>|]+`,
  ].join('|'),
  'g',
)

/** `detail` as the route replies it: host paths replaced by `[path]`, at most DETAIL_MAX characters. */
export function redactDeployDetail(detail: string | null): string | null {
  if (detail == null) return null
  const clean = String(detail).replace(HOST_PATH, '[path]')
  return clean.length > DETAIL_MAX ? `${clean.slice(0, DETAIL_MAX - 1)}…` : clean
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

function parseLimit(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT
  return Math.min(Math.trunc(n), MAX_LIMIT)
}

export function registerInternalDeployRecordsRoutes(router: Router): void {
  router.get(
    '/deploy-records',
    withSandboxCardGuard((req, res) => {
      const caller = sandboxCallerOf(res)
      if (caller) {
        // Reached here only because the gate's wake allow-list admitted it
        // (lib/high-agency-wake-scope.ts, scope `wake_deploy_records`) — but a
        // route handler never trusts the gate alone (obj 901195 convention).
        const wake = sandboxWakeOf(res)
        if (!wake || !wakeMayReadDeployRecords(wake, getDb())) {
          res.status(403).json({
            error:
              "Deploy records are readable only by a High Agency wake of a bot in the install's own-code workspace",
            code: 'not_own_code_workspace',
          })
          return
        }
      }
      const db = getDb()
      const limit = parseLimit(req.query.limit)
      const rows = db
        .prepare(
          `SELECT id, status, step, from_sha, to_sha, detail, created_at, finished_at
             FROM dev_ops_deploys ORDER BY id DESC LIMIT ?`,
        )
        .all(limit) as DeployRecordRow[]
      const deploys = rows.map(row => ({ ...row, detail: redactDeployDetail(row.detail) }))
      res.json({ deploys, limit, live_commit: buildCommit() })
    }),
  )
}

export default registerInternalDeployRecordsRoutes
