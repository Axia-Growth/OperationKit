/**
 * Record a host-run `install/update.sh` deploy (obj 905264, loop L-57).
 *
 * Decision #2442 (owner, 2026-12-30): updates to this install are sometimes run
 * directly on the host with `install/update.sh` through a transient systemd-run
 * unit (remote /opt/operationkit-private.git), not through
 * `services/dev-ops/deploy.ts` or the merged-PR webhook's `services/auto-deploy.ts`.
 * Neither of those paths writes a row for that kind of update, so PR 1305's merge
 * (2026-12-29 19:20:45 UTC) left the server on a new commit (3f5be1ef4006) with no
 * `dev_ops_deploys` row anywhere, and PRs 1263/1286/1292/1303 — which all hardened
 * the webhook/`triggerAutoDeploy` chain — never touched this path, so none of them
 * could have covered it. The owner's limit on the fix: record this kind of update
 * only; do not switch on automatic deploys and do not change `install_harness_repo`.
 *
 * `install/update.sh` calls `POST /api/internal/install/record-host-update` once
 * `install.sh` has already returned 0 — the exact moment the update that caused
 * the incident ran. The row is inserted DIRECTLY as a terminal status ('deployed'
 * / 'unchanged' / 'failed'), never 'started', so `settleDeploys`
 * (`services/dev-ops/deploy.ts`, which only ever reads `status = 'started'` rows)
 * never touches it and no watcher, merge-queue or auto-deploy logic is reached.
 */
import type Database from 'better-sqlite3'
import { scrub } from './dev-ops/audit.js'

export const HOST_UPDATE_BOT_SLUG = 'host-update'

export type HostUpdateStatus = 'deployed' | 'unchanged' | 'failed'

export interface HostUpdateRecordInput {
  fromSha: string | null
  toSha: string | null
  status: HostUpdateStatus
  /** Free text from update.sh, e.g. which step failed. Never a credential. */
  detail?: string | null
}

/** The row's `detail` text — names the source, so the deploy list reads "host update (install/update.sh)". */
export function hostUpdateDetail(input: Pick<HostUpdateRecordInput, 'detail'>): string {
  const extra = input.detail ? `: ${input.detail}` : ''
  return `source: host update (install/update.sh, run directly on the host)${extra}`
}

/**
 * Insert one terminal `dev_ops_deploys` row for a host-run update. Returns the
 * row id, or null when an identical row (same status/from/to/detail) already
 * exists — a retried call (e.g. update.sh re-run after a transient curl error)
 * must not duplicate the record — or when the write itself failed. Never throws:
 * the caller (update.sh, over the existing `app_internal` helper) must not fail
 * the update because this call failed.
 */
export function recordHostUpdate(db: Database.Database, input: HostUpdateRecordInput): number | null {
  try {
    const detail = scrub(hostUpdateDetail(input), 500)
    const same = db
      .prepare(
        "SELECT id FROM dev_ops_deploys WHERE bot_slug = ? AND status = ? AND from_sha IS ? AND to_sha IS ? AND detail IS ? ORDER BY id DESC LIMIT 1",
      )
      .get(HOST_UPDATE_BOT_SLUG, input.status, input.fromSha, input.toSha, detail) as { id: number } | undefined
    if (same) return null
    return Number(
      db
        .prepare(
          "INSERT INTO dev_ops_deploys (bot_slug, status, step, from_sha, to_sha, detail, finished_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
        )
        .run(HOST_UPDATE_BOT_SLUG, input.status, input.status, input.fromSha, input.toSha, detail).lastInsertRowid,
    )
  } catch (err) {
    console.error(
      '[host-update] could not write the deploy record for %s -> %s: %s',
      input.fromSha ? input.fromSha.slice(0, 12) : 'unknown',
      input.toSha ? input.toSha.slice(0, 12) : 'unknown',
      err instanceof Error ? err.message : String(err),
    )
    return null
  }
}
