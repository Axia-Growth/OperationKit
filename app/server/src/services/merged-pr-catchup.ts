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
 * repo's most recently merged PRs into `main`. GitHub access (obj 905318): the
 * container's `gh` has no login on an install that connected GitHub only in the
 * app (no GH_TOKEN, no `hosts.yml` in GH_CONFIG_DIR — the live server has no
 * /etc/gh at all), so every pass died on "gh auth login". The sweep now asks
 * `resolveLoopGithubAuth` — the SAME server-side chain the delivery loop's
 * background reads already use for this repo (workspace GitHub integration →
 * the loop admin's connection under that person's own "Who can use it" rule →
 * the server's own login) — once per workspace the repo is linked to. No new
 * credential, secret or scope; the token only ever sits on the `gh` child's
 * env. For each merged PR with no `dev_ops_deploys` row yet for its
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
import { selfRepo } from './auto-deploy.js'
import { collectFromMergedPR, type MergedPRPayload } from './changelog.js'
import { shipDevItemsForMergedPr, runAutoDeployForMergedPr, CATCHUP_SKIP_REASON_MARKER, isOwnCheckoutRepo } from './merged-pr-finish.js'
import { ownCheckoutOriginRepo } from '../lib/own-code-checkout.js'
import { ghExecEnv } from './poller-ai-review.js'
import { isGhCredentialRejected, isGhNotLoggedIn, serverGhLoginPresent } from './grant-merge-github-auth.js'
import { resolveLoopGithubAuth, type LoopGithubDeps } from './delivery-loop/github-auth.js'
import { loopOwnerPerson } from './delivery-loop/settings.js'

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

/**
 * Why a `gh` call failed, as a FIXED phrase (obj 905318). The raw error text
 * (gh's command line and whatever GitHub printed) is never logged: the sweep's
 * error lines carry the repo and one of these reasons, nothing else.
 */
export function ghFailureReason(err: unknown): string {
  if (err instanceof SyntaxError) return 'GitHub answered with text that is not JSON'
  const m = err instanceof Error ? err.message : String(err)
  if (isGhNotLoggedIn(m)) return 'gh has no GitHub login'
  if (isGhCredentialRejected(m)) return 'GitHub rejected the credential'
  if (/Could not resolve to a Repository|HTTP 404|Not Found/i.test(m)) return 'the repo was not found, or this credential cannot see it'
  if (/HTTP 403|rate limit/i.test(m)) return 'GitHub refused the request (403 or rate limit)'
  if (/ETIMEDOUT|timed out|SIGTERM|killed/i.test(m)) return 'gh timed out'
  if (/ENOENT/.test(m)) return 'the gh program is not installed'
  return 'gh failed'
}

/** The workspaces a repo is linked to (Settings → Workspaces → Repos), oldest link first. */
export function workspacesLinkedToRepo(db: Database, repo: string): string[] {
  try {
    const rows = db.prepare('SELECT workspace FROM workspace_repos WHERE lower(github) = lower(?) ORDER BY id').all(repo) as Array<{ workspace: string }>
    return [...new Set(rows.map((r) => String(r.workspace || '').trim()).filter(Boolean))]
  } catch {
    return []
  }
}

export type CatchupGhAccess = { ok: true; gh: GhExec; source: string } | { ok: false; why: string }

export interface CatchupGhDeps {
  env?: NodeJS.ProcessEnv
  /** Passed through to `resolveLoopGithubAuth` (tests fake the stores and the `gh` child). */
  loop?: LoopGithubDeps
  /** The server-login `gh` runner. */
  serverGh?: GhExec
}

/**
 * GitHub read access for one repo, from what the server already has
 * (obj 905318). Never throws; never returns or logs a token.
 *
 *  - a repo linked to a workspace: `resolveLoopGithubAuth` for that workspace
 *    (workspace integration → loop admin's connection → server login);
 *  - a repo no workspace is linked to: the server's own login only.
 */
export async function resolveCatchupGh(db: Database, repo: string, deps: CatchupGhDeps = {}): Promise<CatchupGhAccess> {
  const env = deps.env ?? process.env
  const serverGh = deps.serverGh ?? realGhExecForCatchup
  const workspaces = workspacesLinkedToRepo(db, repo)
  for (const workspace of workspaces) {
    try {
      const auth = await resolveLoopGithubAuth(
        { workspace, repo, grantorUserId: loopOwnerPerson(db) },
        { env, serverExec: (_file, args) => serverGh(args), ...(deps.loop ?? {}) },
      )
      if (auth.ok) return { ok: true, gh: (args) => auth.exec('gh', args), source: auth.source }
    } catch { /* next workspace */ }
  }
  if (workspaces.length === 0) {
    const login = (deps.loop?.serverGhLogin ?? serverGhLoginPresent)(env)
    if (env.GH_TOKEN || env.GITHUB_TOKEN || login) return { ok: true, gh: serverGh, source: 'server_login' }
    return { ok: false, why: 'no workspace is linked to this repo and the server has no GitHub login' }
  }
  return { ok: false, why: 'no usable GitHub credential (workspace GitHub integration, the loop admin\'s GitHub connection, or a server GitHub login)' }
}

const lastNoAccessLogAt = new Map<string, number>()

function logNoAccessOncePerHour(repo: string, why: string, nowMs: number): void {
  const last = lastNoAccessLogAt.get(repo)
  if (last != null && nowMs >= last && nowMs - last < NO_SELF_REPO_LOG_INTERVAL_MS) return
  lastNoAccessLogAt.set(repo, nowMs)
  console.warn('[merged-pr-catchup] %s is not swept: %s. This line is printed at most once an hour.', repo, why)
}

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
    console.error('[merged-pr-catchup] gh pr list failed for %s: %s', repo, ghFailureReason(err))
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

/**
 * First-pass flood guard (obj 905318). The sweep exists for a merge whose
 * event was lost a moment ago (a timeout, a restart window). Before the two
 * checks below, the FIRST pass that reached GitHub would have written one
 * 'skipped' record (plus a changelog entry and a dev-item ship) for every one
 * of the last 30 merges that happened to have no row for its exact commit —
 * weeks of merges that are long live.
 *
 *  - older than MAX_MERGE_AGE_MS: out of the look-back window, never touched;
 *  - a deploy of main that ran AFTER the merge ('deployed', or 'unchanged' =
 *    the code was already at main) already carried it: it is live, and that
 *    deploy's row is its record.
 */
export const MAX_MERGE_AGE_MS = 48 * 60 * 60_000

function coveredByLaterDeploy(db: Database, mergedAtMs: number): boolean {
  const at = new Date(mergedAtMs).toISOString().slice(0, 19).replace('T', ' ')
  return db.prepare("SELECT 1 FROM dev_ops_deploys WHERE status IN ('deployed', 'unchanged') AND created_at > ? LIMIT 1").get(at) !== undefined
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
 * The repos the sweep reads (obj 905279, L-57): `selfRepo()` and, when it names
 * a different repo (or none), the repo the server's own checkout was cloned
 * from. On the live install `selfRepo()` holds the shipped placeholder, so the
 * sweep used to ask GitHub about a repo that does not exist and never caught a
 * single merge. A merge in the checkout's repo is still never deployed from
 * here (`runAutoDeployForMergedPr` with a forced skip, and `shouldAutoDeploy`
 * is false for it anyway): only its 'skipped' record is written.
 */
export function catchupRepos(self: string = selfRepo(), own: string = ownCheckoutOriginRepo()): string[] {
  const out: string[] = []
  if (self) out.push(self)
  if (own && own !== self.trim().toLowerCase()) out.push(own)
  return out
}

/**
 * `catchupRepos()` minus a deploy-setting repo that cannot be this install's
 * code (obj 905318): when the server knows the repo it runs from, and the
 * setting names a DIFFERENT repo that no workspace is linked to (the shipped
 * placeholder "your-org/operationkit" on the live install), GitHub is not
 * asked about it at all. The setting itself is not read differently or changed.
 */
export function sweptRepos(db: Database, self: string = selfRepo(), own: string = ownCheckoutOriginRepo()): string[] {
  return catchupRepos(self, own).filter((r) => !(own && r === self && r.trim().toLowerCase() !== own && workspacesLinkedToRepo(db, r).length === 0))
}

/**
 * Run the missed-merge catch-up once. Never throws: every failure (a `gh`
 * error, a bad JSON body, a DB error for one PR) is logged and the sweep
 * continues with the next PR; a failure for one merge never stops the rest.
 */
export async function runMergedPrCatchup(
  opts: { db?: Database; gh?: GhExec; ghDeps?: CatchupGhDeps; now?: () => number; repo?: string; limit?: number } = {},
): Promise<CatchupResult> {
  const db = opts.db ?? getDb()
  const repos = opts.repo != null ? (opts.repo ? [opts.repo] : []) : sweptRepos(db)
  const now = opts.now ?? Date.now
  if (repos.length === 0) {
    // obj 905168 (L-57): say so instead of doing nothing silently — at most
    // once an hour, and not at all when the sweep is switched off anyway.
    if (mergedPrCatchupEnabled(db)) logNoSelfRepoOncePerHour(now())
    return NOOP_RESULT
  }
  if (!mergedPrCatchupEnabled(db)) return NOOP_RESULT

  let checked = 0
  let handled = 0
  for (const listed of repos) {
    let gh = opts.gh
    if (!gh) {
      const access = await resolveCatchupGh(db, listed, opts.ghDeps)
      if (!access.ok) {
        logNoAccessOncePerHour(listed, access.why, now())
        continue
      }
      gh = access.gh
    }
    // The checkout's slug is lower-case; the changelog and the records use the
    // name GitHub spells (UNIQUE(repo, pr_number) is case-sensitive), so ask once.
    const repo = listed === selfRepo() || opts.repo != null ? listed : await canonicalRepoName(gh, listed)
    if (!repo) continue
    const r = await catchupRepo(db, gh, repo, now, opts.limit ?? 30)
    checked += r.checked
    handled += r.handled
  }
  return { checked, handled }
}

/** GitHub's own spelling of `owner/repo` ("Owner/Repo"), or '' when it cannot be read (logged). */
export async function canonicalRepoName(gh: GhExec, repo: string): Promise<string> {
  try {
    const name = (await gh(['repo', 'view', repo, '--json', 'nameWithOwner', '-q', '.nameWithOwner'])).trim()
    if (/^[\w.-]+\/[\w.-]+$/.test(name) && name.toLowerCase() === repo.toLowerCase()) return name
    console.error('[merged-pr-catchup] gh repo view gave an unexpected name for %s; this repo is not swept this pass', repo)
  } catch (err) {
    console.error('[merged-pr-catchup] gh repo view failed for %s: %s', repo, ghFailureReason(err))
  }
  return ''
}

async function catchupRepo(db: Database, gh: GhExec, repo: string, now: () => number, limit: number): Promise<CatchupResult> {
  // Only this install's own repo: the deploy setting's, or the one the server runs from.
  const self = selfRepo()
  if (!((self && repo === self) || isOwnCheckoutRepo(repo))) return NOOP_RESULT
  const merges = await listRecentSelfRepoMerges(gh, repo, limit)

  let checked = 0
  let handled = 0
  for (const m of merges) {
    // A merge to main of a repo this sweep reads. Whether it may deploy is
    // never decided here: every caught-up merge is a forced skip.
    if (m.baseRefName !== 'main') continue
    checked++
    if (!m.mergedAt) continue
    const mergedAtMs = Date.parse(m.mergedAt)
    if (!Number.isFinite(mergedAtMs)) continue // no readable merge time: its age cannot be judged, so nothing is written
    if (now() - mergedAtMs < MIN_MERGE_AGE_MS) continue // may still be in flight on the real webhook path
    if (now() - mergedAtMs > MAX_MERGE_AGE_MS) continue // outside the look-back window
    if (alreadyHasDeployRecord(db, m.mergeCommitSha)) continue
    try {
      if (coveredByLaterDeploy(db, mergedAtMs)) continue // already live: a deploy of main ran after this merge
    } catch (e) {
      console.error('[merged-pr-catchup] could not read deploy records for %s#%d; nothing written for it: %s', repo, m.number, (e as Error).message)
      continue
    }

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
