/**
 * Catch-up for a self-repo merged-PR webhook delivery GitHub gave up on
 * (L-57, obj 905104).
 *
 * GitHub does not retry a failed delivery. If the `pull_request` closed+merged
 * webhook for THIS install's own main times out (the 2026-12-26 20:00 UTC PR
 * 1287 10s-timeout) or the server is down/restarting when it fires (the
 * 2026-12-25 02:42-02:45 502s during a deploy restart), nothing ever ran the
 * merged-PR handling for that merge — no changelog entry, no dev-item ship,
 * and — what L-57 is about — no `dev_ops_deploys` record, so the app can never
 * say whether that merge deployed or was skipped.
 *
 * This sweep (run on a timer, and once at boot so a restart-window loss is
 * covered too — see `startMergedPrCatchupTimer`) asks GitHub for the self
 * repo's most recently merged PRs into `main`, using the SERVER's own `gh`
 * login (`ghExecEnv`/`realGhExec`, the same credential the state poller
 * already uses for repo-agnostic reads — no card/session token, no new
 * permission). For each merged PR with no `dev_ops_deploys` row yet for its
 * merge commit, it runs the SAME merged-PR handling the webhook runs
 * (idempotent: `collectFromMergedPR` upserts on UNIQUE(repo, pr_number),
 * `shipDevItemsForMergedPr` is a no-op on an already-shipped item) — except
 * auto-deploy, which this path NEVER starts: `runAutoDeployForMergedPr` is
 * always called with a forced skip reason, so it always writes exactly ONE
 * 'skipped' `dev_ops_deploys` row saying the merge event was missed and was
 * caught up later, and that the PR is merged but not live until a person
 * deploys.
 *
 * Idempotent by construction: a merge already carrying ANY `dev_ops_deploys`
 * row for its commit (written by the real webhook, an earlier catch-up pass,
 * or a real deploy that covered it) is skipped outright, before anything is
 * re-run. A late REAL delivery that arrives after a catch-up pass already
 * recorded the merge is caught by `runAutoDeployForMergedPr`'s own
 * catch-up-aware guard (services/merged-pr-finish.ts) and writes nothing more.
 */
import { execFile } from 'child_process'
import type { Database } from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { selfRepo, shouldAutoDeploy } from './auto-deploy.js'
import { collectFromMergedPR, type MergedPRPayload } from './changelog.js'
import { shipDevItemsForMergedPr, runAutoDeployForMergedPr, CATCHUP_SKIP_REASON_MARKER } from './merged-pr-finish.js'
import { ghExecEnv } from './poller-ai-review.js'

export type GhExec = (args: string[]) => Promise<string>

/** Production `gh` runner — identical credential/shape to `realGhExec` in
 *  poller-ai-review.ts / files-touched.ts (the server's own GitHub login via
 *  GH_CONFIG_DIR=/etc/gh). A separate export, not a re-export, so tests can
 *  mock this module's `gh` call without reaching into the poller's. */
export const realGhExecForCatchup: GhExec = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: ghExecEnv() }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout.trim())
    })
  })

export const MERGED_PR_CATCHUP_ENABLED_KEY = 'merged_pr_catchup_enabled'

/** Owner kill switch — on by default (same convention as pr_state_refresh_enabled
 *  / oss_sync_watch_enabled: a correctness/observability sweep that ships ON,
 *  with an explicit off switch). Unreadable settings → on (fails open: the
 *  sweep only ever WRITES a 'skipped' record or re-runs idempotent work, it
 *  never deploys, so failing open here costs nothing a failing-closed read
 *  would protect). */
export function mergedPrCatchupEnabled(db: Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CC_MERGED_PR_CATCHUP === '0') return false
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MERGED_PR_CATCHUP_ENABLED_KEY) as { value?: string } | undefined
    return row?.value !== '0'
  } catch {
    return true
  }
}

export interface CatchupGhPr {
  number: number
  mergeCommitSha: string | null
  mergedAt: string | null
  title: string
  body: string | null
  baseRefName: string | null
  headRefName: string | null
  author: string | null
  mergedBy: string | null
  labels: string[]
}

/** Recently-merged PRs into `main` for the self repo. Never throws — `[]` on
 *  any `gh` failure (logged); the next tick tries again. */
export async function listRecentSelfRepoMerges(gh: GhExec, repo: string, limit = 30): Promise<CatchupGhPr[]> {
  try {
    const raw = await gh([
      'pr', 'list', '--repo', repo, '--state', 'merged', '--base', 'main',
      '--limit', String(limit),
      '--json', 'number,mergeCommit,mergedAt,title,body,baseRefName,headRefName,author,mergedBy,labels',
    ])
    const rows = JSON.parse(raw) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      number: Number(r.number),
      mergeCommitSha: (r.mergeCommit as { oid?: string } | null)?.oid ?? null,
      mergedAt: (r.mergedAt as string) ?? null,
      title: (r.title as string) ?? '',
      body: (r.body as string) ?? '',
      baseRefName: (r.baseRefName as string) ?? null,
      headRefName: (r.headRefName as string) ?? null,
      author: (r.author as { login?: string } | null)?.login ?? null,
      mergedBy: (r.mergedBy as { login?: string } | null)?.login ?? null,
      labels: Array.isArray(r.labels) ? (r.labels as Array<{ name?: string }>).map((l) => l?.name || '').filter(Boolean) : [],
    }))
  } catch (err) {
    console.error('[merged-pr-catchup] gh pr list failed:', err instanceof Error ? err.message : String(err))
    return []
  }
}

/** Already handled: ANY `dev_ops_deploys` row exists for this exact merge
 *  commit (the real webhook, an earlier catch-up pass, or a real deploy that
 *  covered it). */
function alreadyHasDeployRecord(db: Database, toSha: string | null): boolean {
  if (!toSha) return false
  return db.prepare('SELECT 1 FROM dev_ops_deploys WHERE to_sha = ? LIMIT 1').get(toSha) !== undefined
}

export function catchupSkipReason(repo: string, prNumber: number): string {
  return (
    `the ${CATCHUP_SKIP_REASON_MARKER} for ${repo}#${prNumber}, and this merge was caught up later by ` +
    'the missed-merge sweep. Merged, not live until a person deploys.'
  )
}

/** Don't race a merge the real webhook may still be mid-flight on. */
export const MIN_MERGE_AGE_MS = 2 * 60_000

export interface CatchupResult {
  /** Self-repo main merges GitHub reported that were eligible for the check. */
  checked: number
  /** Merges that had no deploy record yet and were caught up by this pass. */
  handled: number
}

const NOOP_RESULT: CatchupResult = { checked: 0, handled: 0 }

/** How often the "no own repo, nothing done" line may print (obj 905168). */
export const NO_SELF_REPO_LOG_INTERVAL_MS = 60 * 60_000
let lastNoSelfRepoLogAt: number | null = null

function logNoSelfRepoOncePerHour(nowMs: number): void {
  if (lastNoSelfRepoLogAt != null && nowMs - lastNoSelfRepoLogAt < NO_SELF_REPO_LOG_INTERVAL_MS && nowMs >= lastNoSelfRepoLogAt) return
  lastNoSelfRepoLogAt = nowMs
  console.warn(
    '[merged-pr-catchup] did nothing: this install does not know its own repo ' +
      '(install_harness_repo / HARNESS_REPO not set), so missed merges cannot be looked up. ' +
      'This line is printed at most once an hour.',
  )
}

/**
 * Run the missed-merge catch-up once. Never throws: every failure (a `gh`
 * error, a bad JSON body, a DB error for one PR) is logged and the sweep
 * continues with the next PR; a failure for one merge never stops the rest.
 */
export async function runMergedPrCatchup(
  opts: { db?: Database; gh?: GhExec; now?: () => number; repo?: string; limit?: number } = {},
): Promise<CatchupResult> {
  const db = opts.db ?? getDb()
  const repo = opts.repo ?? selfRepo()
  const now = opts.now ?? Date.now
  if (!repo) {
    // obj 905168 (L-57): say so instead of doing nothing silently — at most
    // once an hour, and not at all when the sweep is switched off anyway.
    if (mergedPrCatchupEnabled(db)) logNoSelfRepoOncePerHour(now())
    return NOOP_RESULT
  }
  if (!mergedPrCatchupEnabled(db)) return NOOP_RESULT

  const gh = opts.gh ?? realGhExecForCatchup
  const merges = await listRecentSelfRepoMerges(gh, repo, opts.limit ?? 30)

  let checked = 0
  let handled = 0
  for (const m of merges) {
    if (!shouldAutoDeploy({ repo, baseRef: m.baseRefName })) continue
    checked++
    if (!m.mergedAt) continue
    const mergedAtMs = Date.parse(m.mergedAt)
    if (Number.isFinite(mergedAtMs) && now() - mergedAtMs < MIN_MERGE_AGE_MS) continue // may still be in flight on the real webhook path
    if (alreadyHasDeployRecord(db, m.mergeCommitSha)) continue

    const normalized: MergedPRPayload = {
      repo,
      prNumber: m.number,
      prUrl: `https://github.com/${repo}/pull/${m.number}`,
      mergeCommitSha: m.mergeCommitSha,
      author: m.author,
      mergedAt: m.mergedAt,
      title: m.title,
      body: m.body ?? '',
      labels: m.labels,
    }
    try {
      const { entryId } = collectFromMergedPR(normalized)
      if (entryId && m.mergedBy) {
        try {
          db.prepare('UPDATE changelog_entries SET merged_by = ? WHERE id = ?').run(String(m.mergedBy).slice(0, 100), entryId)
        } catch (e) {
          console.warn('[merged-pr-catchup] merged_by stamp failed:', (e as Error).message)
        }
      }
      try {
        shipDevItemsForMergedPr({ normalized, prBody: m.body ?? '', headRef: m.headRefName, entryId, mergedAt: m.mergedAt })
      } catch (e) {
        console.warn('[merged-pr-catchup] dev-item ship failed:', (e as Error).message)
      }
      // NEVER a deploy from this path — unconditional, no gate consulted.
      runAutoDeployForMergedPr({
        repo,
        prNumber: m.number,
        baseRef: m.baseRefName,
        mergeCommitSha: m.mergeCommitSha,
        forceSkipReason: catchupSkipReason(repo, m.number),
      })
      console.log(`[merged-pr-catchup] caught up missed merge ${repo}#${m.number} (${m.mergeCommitSha ? m.mergeCommitSha.slice(0, 12) : 'unknown sha'})`)
      handled++
    } catch (e) {
      console.error(`[merged-pr-catchup] failed to catch up ${repo}#${m.number}:`, (e as Error).message)
    }
  }
  return { checked, handled }
}

// ── Scheduling: a timer, plus once at boot (mirrors services/dev-ops/tick.ts) ──

const CATCHUP_INTERVAL_MS = 5 * 60_000
let timer: ReturnType<typeof setInterval> | null = null
let busy = false

async function tickOnce(): Promise<void> {
  if (busy) return
  busy = true
  try {
    const r = await runMergedPrCatchup()
    if (r.handled > 0) console.log(`[merged-pr-catchup] tick: checked ${r.checked}, caught up ${r.handled}`)
  } catch (err) {
    console.error('[merged-pr-catchup] tick failed:', err instanceof Error ? err.message : String(err))
  } finally {
    busy = false
  }
}

/** Host only (index.ts; never on a scratch instance). The first pass runs
 *  shortly after boot — the ONE place a merge lost during a deploy-restart
 *  window (no webhook delivery could reach a server that was not up) gets
 *  caught, since a boot is exactly when that window just ended. */
export function startMergedPrCatchupTimer(): void {
  if (timer) return
  setTimeout(() => { void tickOnce() }, 10_000).unref?.()
  timer = setInterval(() => { void tickOnce() }, CATCHUP_INTERVAL_MS)
  timer.unref?.()
}

export function stopMergedPrCatchupTimer(): void {
  if (timer) clearInterval(timer)
  timer = null
}
