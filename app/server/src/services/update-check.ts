/**
 * "A newer version is available" for a self-hosted install (obj 904177).
 *
 * Self-hosters run the code they cloned and nothing updates by itself, so a person
 * running their own copy had no way to see that a newer version was waiting.
 * This tells an admin, read-only, and links to the update steps. It NEVER updates anything: the
 * update stays one command a person runs (install/update.sh).
 *
 * Where it looks: the GitHub repository and branch the install was cloned from.
 * install.sh writes them as OK_UPDATE_REPO (owner/name) and OK_UPDATE_BRANCH
 * (default main) from the code folder's own `origin`, so a fork checks the fork.
 * No OK_UPDATE_REPO (the operator's live checkout, a non-GitHub clone) = `off`.
 * Kill switch: `settings.update_check_enabled='0'` (env CC_UPDATE_CHECK=0 wins).
 *
 * How: ONE unauthenticated GitHub call, `compare/<running commit>...<branch>`,
 * at most once every 6 hours (only when an admin opens a page that asks), shared
 * by every caller. No credential, no install identity, nothing about the install
 * is sent beyond the running commit id in the URL (public code). A commit GitHub
 * does not know (a private build), a network error, or a rate limit is `unknown`,
 * never "up to date" and never "update now".
 */
import { buildCommit } from '../lib/build-info.js'
import { readSetting, type SettingsDbSource } from '../lib/settings.js'

export type UpdateState = 'off' | 'current' | 'behind' | 'unknown'

export interface UpdateStatus {
  state: UpdateState
  /** Plain words for the person; always set. */
  message: string
  /** The repository checked, `owner/name` (null when off). */
  repo: string | null
  branch: string | null
  /** The running commit (12 chars) or null when unknown. */
  running: string | null
  /** Newest commit on the branch (12 chars), when known. */
  latest: string | null
  latest_date: string | null
  /** How many changes the branch has that this install does not. */
  behind_by: number
  /** Where the update steps are. */
  steps_url: string | null
  /** Where the list of changes is (GitHub compare page), when behind. */
  changes_url: string | null
  checked_at: string | null
  /** The one command that updates this server (run there by a person). */
  update_command: string
  /** The read-only "what is new?" command. */
  check_command: string
}

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** A failed read is retried sooner than a good one. */
export const UPDATE_CHECK_RETRY_MS = 30 * 60 * 1000
const FETCH_TIMEOUT_MS = 8000

const PATH_RE = /^\/[A-Za-z0-9._/-]{1,200}$/

/**
 * The exact update commands for THIS install, from the code folder and config
 * paths compose already passes (CC_DEV_OPS_SRC_DIR / CC_DEV_OPS_CONFIG). The
 * config flag is left out when it is the default (client.conf in the code folder).
 */
export function updateCommands(env: NodeJS.ProcessEnv = process.env): { update: string; check: string } {
  const srcRaw = (env.CC_DEV_OPS_SRC_DIR || '').trim()
  const src = PATH_RE.test(srcRaw) && !srcRaw.includes('..') ? srcRaw.replace(/\/+$/, '') : '/opt/operationkit-src'
  const confRaw = (env.CC_DEV_OPS_CONFIG || '').trim()
  const conf = PATH_RE.test(confRaw) && !confRaw.includes('..') ? confRaw : `${src}/client.conf`
  const script = `sudo bash ${src}/install/update.sh`
  const update = conf === `${src}/client.conf` ? script : `${script} --config ${conf}`
  return { update, check: `${script} --check` }
}

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/

/** owner/name from OK_UPDATE_REPO; also accepts a GitHub https/ssh URL. */
export function parseUpdateRepo(raw: string | undefined | null): string | null {
  let v = (raw || '').trim()
  if (!v) return null
  const m = v.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/)
  if (m) v = m[1]
  if (!REPO_RE.test(v) || v.includes('..')) return null
  return v
}

export function parseUpdateBranch(raw: string | undefined | null): string {
  const v = (raw || '').trim()
  return v && BRANCH_RE.test(v) && !v.includes('..') ? v : 'main'
}

export function updateCheckEnabled(db: SettingsDbSource | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = (env.CC_UPDATE_CHECK || '').trim().toLowerCase()
  if (['0', 'off', 'false', 'no'].includes(e)) return false
  if (['1', 'on', 'true', 'yes'].includes(e)) return true
  return (readSetting(db, 'update_check_enabled') ?? '1').trim() !== '0'
}

function stepsUrl(repo: string, branch: string): string {
  return `https://github.com/${repo}/blob/${branch}/INSTALL.md#updating`
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

interface CompareBody {
  status?: string
  ahead_by?: number
  behind_by?: number
  commits?: Array<{ sha?: string; commit?: { committer?: { date?: string }; author?: { date?: string } } }>
}

/**
 * One check, no cache. Pure apart from `fetchImpl`; exported for tests.
 * `compare/<running>...<branch>`: `ahead_by` = commits on the branch this
 * install does not have.
 */
export async function checkForUpdate(opts: {
  repo: string
  branch: string
  running: string | null
  fetchImpl?: FetchLike
  now?: Date
  env?: NodeJS.ProcessEnv
}): Promise<UpdateStatus> {
  const { repo, branch, running } = opts
  const now = (opts.now ?? new Date()).toISOString()
  const cmds = updateCommands(opts.env)
  const base: UpdateStatus = {
    state: 'unknown', message: '', repo, branch, running, latest: null, latest_date: null,
    behind_by: 0, steps_url: stepsUrl(repo, branch), changes_url: null, checked_at: now,
    update_command: cmds.update, check_command: cmds.check,
  }
  if (!running) {
    return { ...base, message: 'This install does not know which version it runs, so it cannot tell whether a newer one exists.' }
  }
  const fetchImpl: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  const url = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(running)}...${encodeURIComponent(branch)}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS)
  try {
    const r = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'operationkit-update-check' },
      signal: ctrl.signal,
    })
    if (r.status === 404) {
      return { ...base, message: `GitHub does not know this install's version in ${repo} (a private or local build), so there is nothing to compare.` }
    }
    if (r.status === 403 || r.status === 429) {
      return { ...base, message: 'GitHub asked us to slow down. The check runs again later.' }
    }
    if (!r.ok) return { ...base, message: `GitHub answered ${r.status}. The check runs again later.` }
    const body = (await r.json()) as CompareBody
    const ahead = Number(body.ahead_by ?? 0)
    const last = body.commits && body.commits.length ? body.commits[body.commits.length - 1] : undefined
    const latest = last?.sha ? last.sha.slice(0, 12) : running
    const latestDate = last?.commit?.committer?.date ?? last?.commit?.author?.date ?? null
    if (body.status === 'identical' || (Number.isFinite(ahead) && ahead === 0 && typeof body.status === 'string')) {
      return { ...base, state: 'current', latest: running, message: 'You are running the newest version.' }
    }
    if (Number.isFinite(ahead) && ahead > 0) {
      const n = Math.floor(ahead)
      return {
        ...base,
        state: 'behind',
        behind_by: n,
        latest,
        latest_date: latestDate,
        changes_url: `https://github.com/${repo}/compare/${running}...${branch}`,
        message: `A newer version is available: ${n} change${n === 1 ? '' : 's'} since this install was last updated.`,
      }
    }
    return { ...base, message: 'Could not read the answer from GitHub. The check runs again later.' }
  } catch {
    return { ...base, message: 'Could not reach GitHub to check for a newer version. The check runs again later.' }
  } finally {
    clearTimeout(timer)
  }
}

let cache: { key: string; at: number; status: UpdateStatus } | null = null
let inflight: { key: string; p: Promise<UpdateStatus> } | null = null

/** Test hook. */
export function resetUpdateCheckCache(): void {
  cache = null
  inflight = null
}

/**
 * The status an admin sees. Cached for 6 hours (30 minutes after a failed read);
 * concurrent callers share one GitHub call.
 */
export async function getUpdateStatus(opts: {
  db?: SettingsDbSource | null
  env?: NodeJS.ProcessEnv
  fetchImpl?: FetchLike
  now?: () => number
} = {}): Promise<UpdateStatus> {
  const env = opts.env ?? process.env
  const repo = parseUpdateRepo(env.OK_UPDATE_REPO)
  const branch = parseUpdateBranch(env.OK_UPDATE_BRANCH)
  const cmds = updateCommands(env)
  const off = (message: string): UpdateStatus => ({
    state: 'off', message, repo, branch: repo ? branch : null, running: buildCommit(),
    latest: null, latest_date: null, behind_by: 0,
    steps_url: repo ? stepsUrl(repo, branch) : null, changes_url: null, checked_at: null,
    update_command: cmds.update, check_command: cmds.check,
  })
  if (!updateCheckEnabled(opts.db, env)) return off('The update check is switched off on this install.')
  if (!repo) return off('This install does not record which GitHub repository it came from, so it does not check for updates.')
  const running = buildCommit()
  const key = `${repo}#${branch}#${running ?? ''}#${cmds.update}`
  const now = (opts.now ?? Date.now)()
  if (cache && cache.key === key) {
    const ttl = cache.status.state === 'unknown' ? UPDATE_CHECK_RETRY_MS : UPDATE_CHECK_INTERVAL_MS
    if (now - cache.at < ttl) return cache.status
  }
  if (inflight && inflight.key === key) return inflight.p
  const p = checkForUpdate({ repo, branch, running, fetchImpl: opts.fetchImpl, now: new Date(now), env })
    .then((status) => {
      cache = { key, at: now, status }
      return status
    })
    .finally(() => { if (inflight?.p === p) inflight = null })
  inflight = { key, p }
  return p
}
