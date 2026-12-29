/**
 * Shipping pipeline for one card (L-27 B6, obj 902857): PR merged → Public repo
 * synced → Live on server. Read-only. Nothing here merges, syncs, deploys,
 * restarts, fetches or writes a row; it adds no credential and no permission.
 *
 * Where each step comes from (all of it already existed):
 *
 *   PR merged           `gh pr view … state,mergedAt,mergeCommit,statusCheckRollup`
 *                       through the card's own GitHub read (`cardGithubExec`, the
 *                       verification strip's reader). When GitHub cannot be read:
 *                       the stored `objective_prs.state` (webhook + pr-state-refresh)
 *                       and the merge commit from `changelog_entries`,
 *                       `delivery_loop_merges` or the squash subject on origin/main.
 *
 *   Public repo synced  the public repo named by the sync watcher's config
 *                       (`ossSyncPublicRepo`). Each sync commit there carries an
 *                       `Upstream-Commit:` trailer (oss-sync.yml) naming the private
 *                       commit it was built from: the step is done when a trailer on
 *                       public main contains the card's merge commit; in progress
 *                       when the open sync pull request's head does (blocked or
 *                       not from the watcher's `oss_sync_watch_state` row) or while
 *                       the "Gate then sync to public" check on the merged PR runs.
 *                       An install with no public copy has no such step.
 *
 *   Live on server      the commit this process runs (`buildCommit()`, the value
 *                       /api/health reports, pinned at boot) CONTAINS the merge
 *                       commit. Asked of the private checkout first
 *                       (`liveContainsCommit`, deploy-waiting.ts), then of GitHub's
 *                       compare, and when the server runs a public commit, through
 *                       that commit's own `Upstream-Commit:` trailer. Never inferred
 *                       from the merge, a deploy row or a clock. The time and
 *                       "a deploy is running" come from `dev_ops_deploys` (host
 *                       watcher and Dev deploys) and `chat_deploys`.
 *
 * It does not look at DRIFT_GUARD: an image install with no drift guard still
 * answers. A source that cannot be read gives `unknown` ("Not known") for that
 * step, never `done`.
 *
 * What leaves this module is step states, times and reason codes from a closed
 * list (shared/delivery-status.ts): no commit id, path or secret name, so every
 * reader of the card may see all of it.
 */
import type { Database } from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { ExecFn } from './ci-green-gate-decide.js'
import { parseRepoFromPrUrl } from './objective-prs.js'
import { liveContainsCommit, prNumberFromSubject, gitProbeFor, type GitProbe } from './deploy-waiting.js'
import type { DeliveryPipeline, DeliveryReason, DeliveryStep } from '../../../shared/delivery-status.js'

/** The check oss-sync.yml reports on a merged pull request. */
export const SYNC_CHECK_NAME = 'Gate then sync to public'
export const SYNC_PR_BRANCH = 'sync/from-upstream'
const TRAILER_RE = /^Upstream-Commit: ([0-9a-f]{40})\s*$/m
const SHA_RE = /^[0-9a-f]{7,40}$/i
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/

export const OPEN_TTL_MS = 60_000
export const SETTLED_TTL_MS = 10 * 60_000
export const FAILED_TTL_MS = 15_000
export const MIN_REFRESH_MS = 15_000
/** How many public commits one read looks back through for a sync trailer. */
export const PUBLIC_LOOKBACK = 40
/** A `started` deploy row older than this is not "running now". */
export const DEPLOY_RUNNING_MAX_MS = 2 * 60 * 60_000
const CACHE_MAX = 500

type Tri = boolean | null

export interface DeliveryDeps {
  now?: () => number
  /** This install's own code repos (`owner/name`). A PR anywhere else has no pipeline. */
  ownRepos?: () => string[]
  /** The public repo the private code is published to; '' = this install has none. */
  publicRepo?: () => string
  /** What this process runs. */
  liveCommit?: () => string | null
  /** `git` in the private checkout; null = no checkout to ask. */
  git?: GitProbe | null
  /** `gh` for the card's own repo; null = no credential. */
  privateExec?: (objectiveId: number, repo: string) => ExecFn | null
  /** `gh` for the public repo; null = no credential. */
  publicExec?: (workspace: string | null) => ExecFn | null
  /** Ask GitHub again (still at most once per MIN_REFRESH_MS per source). */
  refresh?: boolean
}

type Resolved = Required<Omit<DeliveryDeps, 'refresh'>> & { refresh: boolean }

// ── caches (GitHub answers only; local git and the DB are read every time) ───

interface Timed<T> { at: number; ttl: number; value: T }
const prCache = new Map<string, Timed<PrFacts | null>>()
const trailerCache = new Map<string, Timed<Trailer[] | null>>()
const syncPrCache = new Map<string, Timed<OpenSyncPr | null | undefined>>()
/** `ancestor>descendant` → the definite answer. Two commits never change relation. */
const ancestry = new Map<string, boolean>()
const fullSha = new Map<string, string>()

/** Test hook: forget every cached read. */
export function resetDeliveryCache(): void {
  prCache.clear(); trailerCache.clear(); syncPrCache.clear(); ancestry.clear(); fullSha.clear()
}

function put<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.delete(k)
  m.set(k, v)
  if (m.size > CACHE_MAX) m.delete(m.keys().next().value as K)
}

async function cached<T>(m: Map<string, Timed<T>>, key: string, d: Resolved, read: () => Promise<{ value: T; ttl: number }>): Promise<T> {
  const hit = m.get(key)
  if (hit) {
    const age = d.now() - hit.at
    if (age < (d.refresh ? Math.min(MIN_REFRESH_MS, hit.ttl) : hit.ttl)) return hit.value
  }
  const r = await read()
  put(m, key, { at: d.now(), ttl: r.ttl, value: r.value })
  return r.value
}

// ── GitHub reads ─────────────────────────────────────────────────────────────

type SyncCheck = 'running' | 'failed' | 'passed' | 'absent'

interface PrFacts {
  state: 'open' | 'merged' | 'closed'
  mergedAt: string | null
  mergeSha: string | null
  syncCheck: SyncCheck
}

interface Rollup { name?: string; context?: string; status?: string; conclusion?: string | null; state?: string }

/** The state of the "Gate then sync to public" check among a PR's checks. Pure. */
export function syncCheckOf(rollup: unknown): SyncCheck {
  const rows = (Array.isArray(rollup) ? rollup : []) as Rollup[]
  const mine = rows.filter(c => String(c?.name ?? c?.context ?? '') === SYNC_CHECK_NAME)
  if (mine.length === 0) return 'absent'
  const done = (c: Rollup) => String(c.conclusion ?? c.state ?? '').toUpperCase()
  const running = (c: Rollup) => {
    const s = String(c.status ?? '').toUpperCase()
    return (s !== '' && s !== 'COMPLETED') || ['', 'PENDING', 'EXPECTED'].includes(done(c))
  }
  if (mine.some(running)) return 'running'
  // Any green run means the sync step ran; a skipped run published nothing and is not a failure.
  if (mine.some(c => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(done(c)))) return 'passed'
  return 'failed'
}

async function readPr(exec: ExecFn, repo: string, n: number): Promise<{ value: PrFacts | null; ttl: number }> {
  try {
    const j = JSON.parse(await exec('gh', ['pr', 'view', String(n), '--repo', repo, '--json', 'state,mergedAt,mergeCommit,statusCheckRollup'])) as {
      state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null; statusCheckRollup?: unknown
    }
    const s = String(j.state ?? '').toUpperCase()
    const state = s === 'MERGED' ? 'merged' : s === 'OPEN' ? 'open' : s === 'CLOSED' ? 'closed' : null
    if (!state) return { value: null, ttl: FAILED_TTL_MS }
    const oid = String(j.mergeCommit?.oid ?? '').toLowerCase()
    const facts: PrFacts = {
      state,
      mergedAt: state === 'merged' && j.mergedAt ? String(j.mergedAt) : null,
      mergeSha: state === 'merged' && /^[0-9a-f]{40}$/.test(oid) ? oid : null,
      syncCheck: syncCheckOf(j.statusCheckRollup),
    }
    const settled = state !== 'open' && facts.syncCheck !== 'running'
    return { value: facts, ttl: settled ? SETTLED_TTL_MS : OPEN_TTL_MS }
  } catch {
    return { value: null, ttl: FAILED_TTL_MS }
  }
}

interface Trailer { upstream: string; date: string | null }

/** The sync trailers reachable from `ref` in `repo`, newest first. Null = could not be read. */
async function readTrailers(exec: ExecFn, repo: string, ref: string): Promise<{ value: Trailer[] | null; ttl: number }> {
  try {
    const raw = await exec('gh', ['api', `repos/${repo}/commits?sha=${encodeURIComponent(ref)}&per_page=${PUBLIC_LOOKBACK}`,
      '--jq', '.[] | {date: .commit.committer.date, message: .commit.message}'])
    const out: Trailer[] = []
    for (const line of String(raw || '').split('\n')) {
      if (!line.trim()) continue
      const j = JSON.parse(line) as { date?: string | null; message?: string }
      const m = TRAILER_RE.exec(String(j.message ?? ''))
      if (m) out.push({ upstream: m[1], date: j.date ?? null })
    }
    return { value: out, ttl: OPEN_TTL_MS }
  } catch {
    return { value: null, ttl: FAILED_TTL_MS }
  }
}

interface OpenSyncPr { number: number; upstream: string | null }

/** The open sync pull request and the private commit its head was built from. `undefined` = unreadable, null = none open. */
async function readOpenSyncPr(exec: ExecFn, repo: string): Promise<{ value: OpenSyncPr | null | undefined; ttl: number }> {
  try {
    const rows = JSON.parse(await exec('gh', ['pr', 'list', '--repo', repo, '--head', SYNC_PR_BRANCH, '--state', 'open', '--limit', '5', '--json', 'number,headRefOid']) || '[]') as Array<{ number?: number; headRefOid?: string }>
    const pick = [...rows].filter(r => Number.isInteger(Number(r.number))).sort((a, b) => Number(b.number) - Number(a.number))[0]
    if (!pick) return { value: null, ttl: OPEN_TTL_MS }
    let upstream: string | null = null
    if (pick.headRefOid && SHA_RE.test(pick.headRefOid)) {
      const msg = await exec('gh', ['api', `repos/${repo}/commits/${pick.headRefOid}`, '--jq', '.commit.message'])
      upstream = TRAILER_RE.exec(String(msg ?? ''))?.[1] ?? null
    }
    return { value: { number: Number(pick.number), upstream }, ttl: OPEN_TTL_MS }
  } catch {
    return { value: undefined, ttl: FAILED_TTL_MS }
  }
}

// ── "does B contain A?" ──────────────────────────────────────────────────────

async function resolveFull(exec: ExecFn, repo: string, sha: string): Promise<string | null> {
  if (sha.length === 40) return sha
  const key = `${repo.toLowerCase()}:${sha}`
  const hit = fullSha.get(key)
  if (hit) return hit
  try {
    const full = String(await exec('gh', ['api', `repos/${repo}/commits/${sha}`, '--jq', '.sha'])).trim().toLowerCase()
    if (!/^[0-9a-f]{40}$/.test(full)) return null
    put(fullSha, key, full)
    return full
  } catch {
    return null
  }
}

/** GitHub's compare: is `ancestor` in the history of `descendant`? Null = could not tell. */
async function containsRemote(exec: ExecFn, repo: string, ancestor: string, descendant: string): Promise<Tri> {
  const d = await resolveFull(exec, repo, descendant)
  if (!d) return null
  try {
    const status = String(await exec('gh', ['api', `repos/${repo}/compare/${ancestor}...${d}`, '--jq', '.status'])).trim()
    if (status === 'ahead' || status === 'identical') return true
    if (status === 'behind' || status === 'diverged') return false
    return null
  } catch {
    return null
  }
}

interface Ctx { d: Resolved; card: Objective; repo: string; exec: ExecFn | null }

/** Does private commit `descendant` contain private commit `ancestor`? Local git first, then GitHub. */
async function contains(c: Ctx, ancestor: string, descendant: string): Promise<Tri> {
  const a = ancestor.toLowerCase()
  const b = descendant.toLowerCase()
  const key = `${a}>${b}`
  const hit = ancestry.get(key)
  if (hit !== undefined) return hit
  let r: Tri = c.d.git ? liveContainsCommit(c.d.git, b, a) : null
  if (r == null && c.exec) r = await containsRemote(c.exec, c.repo, a, b)
  if (r != null) put(ancestry, key, r)
  return r
}

// ── stored facts (the DB) ────────────────────────────────────────────────────

interface PrRow { pr_number: number; pr_url: string | null; repo: string | null; state: string }

function prRows(db: Database, card: Objective): PrRow[] {
  let rows: PrRow[] = []
  try {
    rows = db.prepare('SELECT pr_number, pr_url, repo, state FROM objective_prs WHERE objective_id = ? ORDER BY created_at DESC, id DESC').all(card.id) as PrRow[]
  } catch { /* no PR table in a partial env */ }
  const own = card.pr_number != null ? Number(card.pr_number) : null
  if (card.pr_url && own != null && Number.isInteger(own) && !rows.some(r => r.pr_number === own)) {
    rows.unshift({ pr_number: own, pr_url: card.pr_url, repo: null, state: 'unknown' })
  }
  return rows
}

function one<T>(db: Database, sql: string, ...params: unknown[]): T | null {
  try { return (db.prepare(sql).get(...params) as T | undefined) ?? null } catch { return null }
}

/** SQLite `datetime('now')` (UTC, no zone) or an ISO string → ISO. */
export function toIso(v: string | null | undefined): string | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

function storedMerge(db: Database, repo: string, n: number, git: GitProbe | null): { sha: string | null; at: string | null } {
  const cl = one<{ merge_commit_sha: string | null; merged_at: string | null }>(db, 'SELECT merge_commit_sha, merged_at FROM changelog_entries WHERE lower(repo) = lower(?) AND pr_number = ? LIMIT 1', repo, n)
  const term = one<{ merged_at: string | null }>(db, "SELECT merged_at FROM pr_terminal_states WHERE lower(repo) = lower(?) AND pr_number = ? AND state = 'merged'", repo, n)
  const dl = one<{ merge_sha: string | null }>(db, 'SELECT merge_sha FROM delivery_loop_merges WHERE lower(repo) = lower(?) AND pr_number = ?', repo, n)
  const ok = (s: string | null | undefined) => (s && /^[0-9a-f]{40}$/i.test(s.trim()) ? s.trim().toLowerCase() : null)
  let sha = ok(cl?.merge_commit_sha) ?? ok(dl?.merge_sha)
  if (!sha && git) {
    // The squash subject on main ends "(#N)": the same rule the waiting-for-deploy list uses.
    const r = git(['log', 'origin/main', '-n', '5', '--fixed-strings', `--grep=(#${n})`, '--format=%H%x1f%s'])
    if (r.code === 0) {
      for (const line of r.out.split('\n')) {
        const [h, subject] = line.split('\x1f')
        if (ok(h) && prNumberFromSubject(subject ?? '') === n) { sha = ok(h); break }
      }
    }
  }
  return { sha, at: toIso(term?.merged_at) ?? toIso(cl?.merged_at) }
}

interface DeployRow { sha: string; at: string | null }

function deployRows(db: Database): { deployed: DeployRow[]; runningSince: number | null } {
  const deployed: DeployRow[] = []
  let runningSince: number | null = null
  const started = (v: string | null) => { const t = Date.parse(toIso(v) ?? ''); if (Number.isFinite(t)) runningSince = Math.max(runningSince ?? 0, t) }
  try {
    for (const r of db.prepare("SELECT status, to_sha, created_at, finished_at FROM dev_ops_deploys WHERE status IN ('deployed', 'started') ORDER BY id DESC LIMIT 60").all() as Array<{ status: string; to_sha: string | null; created_at: string | null; finished_at: string | null }>) {
      if (r.status === 'started') started(r.created_at)
      else if (r.to_sha && SHA_RE.test(r.to_sha.trim())) deployed.push({ sha: r.to_sha.trim().toLowerCase(), at: toIso(r.finished_at) })
    }
  } catch { /* table absent */ }
  try {
    for (const r of db.prepare("SELECT outcome, to_commit, created_at, finished_at FROM chat_deploys WHERE outcome IN ('deployed', 'started') ORDER BY id DESC LIMIT 60").all() as Array<{ outcome: string; to_commit: string | null; created_at: string | null; finished_at: string | null }>) {
      if (r.outcome === 'started') started(r.created_at)
      else if (r.to_commit && SHA_RE.test(r.to_commit.trim())) deployed.push({ sha: r.to_commit.trim().toLowerCase(), at: toIso(r.finished_at) })
    }
  } catch { /* table absent */ }
  return { deployed, runningSince }
}

function syncPrBlocked(db: Database, publicRepo: string, prNumber: number): boolean {
  const row = one<{ pr_number: number | null; last_outcome: string | null }>(db, 'SELECT pr_number, last_outcome FROM oss_sync_watch_state WHERE repo = ?', publicRepo)
  return !!row && row.pr_number === prNumber && row.last_outcome === 'blocked'
}

// ── the three steps ──────────────────────────────────────────────────────────

const step = (key: DeliveryStep['key'], state: DeliveryStep['state'], reason: DeliveryReason | null = null, at: string | null = null): DeliveryStep =>
  ({ key, state, at: state === 'done' ? at : null, reason })

async function syncedStep(c: Ctx, db: Database, publicRepo: string, merge: string | null, syncCheck: SyncCheck): Promise<DeliveryStep> {
  if (!merge) return step('synced', 'unknown', 'merge_commit_unknown')
  const pub = c.d.publicExec(c.card.workspace ?? null)
  const key = publicRepo.toLowerCase()
  const main = pub ? await cached(trailerCache, `${key}@main`, c.d, () => readTrailers(pub, publicRepo, 'main')) : null
  if (main) {
    // Trailers are newest first and each later sync contains every earlier one,
    // so the first "no" ends the walk. The oldest "yes" is when it arrived.
    let at: string | null = null
    let found = false
    for (const t of main.slice(0, 8)) {
      const r = await contains(c, merge, t.upstream)
      if (r === true) { found = true; at = t.date; continue }
      if (r == null && !found) return step('synced', 'unknown', 'history_unreadable')
      break
    }
    if (found) return step('synced', 'done', null, toIso(at))
  }
  const open = pub ? await cached(syncPrCache, key, c.d, () => readOpenSyncPr(pub, publicRepo)) : undefined
  if (open?.upstream) {
    const r = await contains(c, merge, open.upstream)
    if (r === true) return step('synced', 'in_progress', syncPrBlocked(db, publicRepo, open.number) ? 'in_sync_pr_blocked' : 'in_sync_pr')
    if (r == null && main) return step('synced', 'unknown', 'history_unreadable')
  }
  if (syncCheck === 'running') return step('synced', 'in_progress', 'sync_check_running')
  if (!main || open === undefined) return step('synced', 'unknown', 'public_repo_unreadable')
  return step('synced', 'not_yet', syncCheck === 'failed' ? 'sync_check_failed' : 'not_in_public_repo')
}

/** Does the running commit contain `merge`? Private history first, then the public commit's own trailer. */
async function liveContains(c: Ctx, publicRepo: string, merge: string, live: string): Promise<Tri> {
  const direct = await contains(c, merge, live)
  if (direct != null) return direct
  if (!publicRepo) return null
  // The server may run a commit of the public repo: its history names the private commit it was built from.
  const pub = c.d.publicExec(c.card.workspace ?? null)
  if (!pub) return null
  const trailers = await cached(trailerCache, `${publicRepo.toLowerCase()}@${live}`, c.d, async () => {
    const r = await readTrailers(pub, publicRepo, live)
    return { value: r.value, ttl: r.value ? SETTLED_TTL_MS : FAILED_TTL_MS }
  })
  const newest = trailers?.[0]
  return newest ? contains(c, merge, newest.upstream) : null
}

async function liveStep(c: Ctx, db: Database, publicRepo: string, merge: string | null, mergedAt: string | null): Promise<DeliveryStep> {
  const live = (c.d.liveCommit() || '').trim().toLowerCase()
  if (!SHA_RE.test(live)) return step('live', 'unknown', 'live_commit_unreadable')
  if (!merge) return step('live', 'unknown', 'merge_commit_unknown')
  const r = await liveContains(c, publicRepo, merge, live)
  if (r == null) return step('live', 'unknown', 'history_unreadable')
  const { deployed, runningSince } = deployRows(db)
  if (!r) {
    const running = runningSince != null && c.d.now() - runningSince < DEPLOY_RUNNING_MAX_MS
    return step('live', running ? 'in_progress' : 'not_yet', running ? 'deploy_running' : 'waiting_for_deploy')
  }
  // When: the oldest recorded deploy after the merge that put this change on the
  // server. A deploy record only dates the step; it never decides it.
  const after = Date.parse(mergedAt ?? '')
  let at: string | null = null
  const rows = deployed
    .filter(x => x.at && (!Number.isFinite(after) || Date.parse(x.at) >= after - 60_000))
    .sort((x, y) => Date.parse(x.at!) - Date.parse(y.at!))
    .slice(0, 6)
  for (const row of rows) {
    const same = row.sha.length <= live.length ? live.startsWith(row.sha) : row.sha.startsWith(live)
    if (same || (c.d.git && liveContainsCommit(c.d.git, row.sha, merge) === true)) { at = row.at; break }
  }
  return step('live', 'done', null, at)
}

// ── entry points ─────────────────────────────────────────────────────────────

async function resolveDeps(db: Database, deps: DeliveryDeps): Promise<Resolved> {
  const { CC_REPO_DIR } = await import('../config.js')
  let ownRepos = deps.ownRepos
  if (!ownRepos) {
    const { resolveHarnessRepo } = await import('../lib/install-defaults.js')
    ownRepos = () => {
      const out = new Set<string>()
      const add = (v: string | null | undefined) => { const s = (v || '').trim(); if (REPO_RE.test(s) && !s.includes('..')) out.add(s) }
      try { add(resolveHarnessRepo(process.env, db)) } catch { /* unset */ }
      add(process.env.CC_DEV_OPS_PRIVATE_REPO)
      add(one<{ value: string }>(db, "SELECT value FROM settings WHERE key = 'dev_ops_private_repo'")?.value)
      return [...out]
    }
  }
  let publicRepo = deps.publicRepo
  if (!publicRepo) {
    const { ossSyncPublicRepo } = await import('./oss-sync-watch/watch.js')
    publicRepo = () => ossSyncPublicRepo(db, { repoDir: CC_REPO_DIR })
  }
  let liveCommit = deps.liveCommit
  if (!liveCommit) liveCommit = (await import('../lib/build-info.js')).buildCommit
  let privateExec = deps.privateExec
  if (!privateExec) {
    const { cardGithubExec } = await import('./card-github-exec.js')
    privateExec = (id, repo) => { try { return cardGithubExec(db, id, repo).exec } catch { return null } }
  }
  let publicExec = deps.publicExec
  if (!publicExec) {
    const { resolveMergeGithubAuth } = await import('./grant-merge-github-auth.js')
    publicExec = workspace => { try { return resolveMergeGithubAuth({ workspace })?.exec ?? null } catch { return null } }
  }
  return {
    now: deps.now ?? Date.now,
    ownRepos,
    publicRepo,
    liveCommit,
    git: deps.git === undefined ? gitProbeFor(CC_REPO_DIR) : deps.git,
    privateExec,
    publicExec,
    refresh: !!deps.refresh,
  }
}

/**
 * The card's shipping pipeline, or null when it has none: no pull request, a
 * pull request on a repo that is not this install's own code, or one that was
 * closed without merging. The caller has ALREADY checked the viewer may read `card`.
 */
export async function buildCardDelivery(db: Database, card: Objective, deps: DeliveryDeps = {}): Promise<DeliveryPipeline | null> {
  const rows = prRows(db, card)
  if (rows.length === 0) return null
  const d = await resolveDeps(db, deps)
  const own = new Set(d.ownRepos().map(r => r.toLowerCase()))
  if (own.size === 0) return null
  const candidates = rows
    .map(r => ({ ...r, repo: r.repo || parseRepoFromPrUrl(r.pr_url) || null }))
    .filter((r): r is PrRow & { repo: string } => !!r.repo && own.has(r.repo.toLowerCase()) && r.state !== 'closed')
  // The newest merged pull request, else the newest one still open.
  const pr = candidates.find(r => r.state === 'merged') ?? candidates[0]
  if (!pr) return null

  const exec = d.privateExec(card.id, pr.repo)
  const facts = exec ? await cached(prCache, `${pr.repo.toLowerCase()}#${pr.pr_number}`, d, () => readPr(exec, pr.repo, pr.pr_number)) : null
  if (facts?.state === 'closed') return null
  const c: Ctx = { d, card, repo: pr.repo, exec }
  const base = { pr_number: pr.pr_number, pr_url: pr.pr_url, checked_at: new Date(d.now()).toISOString() }
  const publicRepo = (() => { try { const p = d.publicRepo(); return p && p.toLowerCase() !== pr.repo.toLowerCase() ? p : '' } catch { return '' } })()
  const withSync = (merged: DeliveryStep, synced: DeliveryStep, live: DeliveryStep): DeliveryPipeline =>
    ({ ...base, steps: publicRepo ? [merged, synced, live] : [merged, live] })

  const merged = facts ? facts.state === 'merged' : pr.state === 'merged' ? true : pr.state === 'open' ? false : null
  if (merged === false) {
    return withSync(step('merged', 'not_yet', 'pr_open'), step('synced', 'not_yet', 'waiting_for_merge'), step('live', 'not_yet', 'waiting_for_merge'))
  }
  if (merged == null) {
    return withSync(step('merged', 'unknown', 'pr_state_unreadable'), step('synced', 'unknown', 'pr_state_unreadable'), step('live', 'unknown', 'pr_state_unreadable'))
  }
  const stored = facts?.mergeSha && facts.mergedAt ? null : storedMerge(db, pr.repo, pr.pr_number, d.git)
  const mergeSha = facts?.mergeSha ?? stored?.sha ?? null
  const mergedAt = toIso(facts?.mergedAt) ?? stored?.at ?? null
  const synced = publicRepo ? await syncedStep(c, db, publicRepo, mergeSha, facts?.syncCheck ?? 'absent') : step('synced', 'unknown')
  const live = await liveStep(c, db, publicRepo, mergeSha, mergedAt)
  return withSync(step('merged', 'done', null, mergedAt), synced, live)
}
