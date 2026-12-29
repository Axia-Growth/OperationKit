/**
 * obj 904890 — bring the host's code source up to GitHub main before a deploy.
 *
 * Deploy #34 (2026-12-21, approved in decision #2178) shipped nothing: the host
 * deploy runner's plain `deploy` ran `update.sh --config <conf>`, which fetches
 * from the code folder's own `origin` — the bare store /opt/operationkit-private.git
 * on the host — and nothing on that path ever moved the bare store's main to
 * GitHub's main (only the delivery loop's `loop-deploy` did). The host holds no
 * GitHub credential for the private repo, so the bare store can only be fed from
 * the app's OWN checkout, which the server fetches with its own credential.
 *
 * So a Dev / decision deploy now does what the loop deploy already did:
 *  1. the server fetches GitHub into its own checkout of the repo
 *     (`workspace_repos.repo_path`, else CC_REPO_DIR) and reads `origin/main`;
 *  2. it writes `<data>/dev-ops/deploy-<id>.source.json` =
 *     `{"target":"<GitHub main sha>","checkout":"<HOST path of that checkout>"}`
 *     (no secret in it) next to the request for the host deploy watcher;
 *  3. the watcher passes `<bare> <target> <checkout>` to `host-runner.sh deploy`,
 *     which fetches main from that checkout into the bare store, fast-forwards
 *     the bare store's main to the target (old-value check) and only then runs
 *     `update.sh --remote <bare> --ref main`. Any step that cannot bring the
 *     store up to date ends the deploy as FAILED with a plain reason; "nothing
 *     new" is reported only when the code was already at GitHub main.
 *
 * When step 1 fails the deploy is refused before a row or request is written.
 */
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import type Database from 'better-sqlite3'
import { SELF_DEPLOY_REPO_DIR } from '../auto-deploy.js'
import { bestEffortFetch, resolveGitFetchToken } from '../repo-git-auth.js'
import { resolveHostPathMap, toHostPath } from '../session-jail.js'
import { readDeliveryLoopSettings } from '../delivery-loop/settings.js'
import { scrub } from './audit.js'

const SHA40 = /^[0-9a-f]{40}$/
const PLAIN_ABS = /^\/[A-Za-z0-9._/-]+$/
export const plainAbs = (p: string): boolean => PLAIN_ABS.test(p) && !p.split('/').includes('..')

/** The app's checkout of a repo: its `workspace_repos.repo_path`, else CC_REPO_DIR. */
export function appCheckoutDir(db: Database.Database, repo: string, fallback: string = SELF_DEPLOY_REPO_DIR): string {
  try {
    const rows = db.prepare("SELECT repo_path FROM workspace_repos WHERE lower(github) = lower(?) AND repo_path IS NOT NULL AND repo_path <> '' ORDER BY id").all(repo) as Array<{ repo_path: string }>
    for (const r of rows) {
      const p = r.repo_path.trim().replace(/\/+$/, '')
      if (plainAbs(p) && fs.existsSync(p)) return p
    }
  } catch { /* fall through */ }
  return fallback
}

export interface DeploySource {
  /** GitHub main of the repo, as the server just fetched it. */
  target: string
  /** HOST path of the app's checkout the host runner fetches the target from. */
  checkout: string
  repo: string
}

export type DeploySourceResult = { ok: true; source: DeploySource } | { ok: false; code: string; why: string }

export interface DeploySourceDeps {
  env?: NodeJS.ProcessEnv
  dir?: string
  token?: () => string | null
  /** Server-side `git fetch origin` in the checkout; true = it worked. */
  fetch?: (dir: string, token: string | null) => boolean
  /** `git rev-parse refs/remotes/origin/main` in the checkout ('' = unreadable). */
  originMain?: (dir: string) => string
}

const gitOriginMain = (dir: string): string => {
  try {
    return execFileSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

/**
 * Fetch GitHub into the app's checkout and read its main. Refuses (nothing
 * queued) when the repo, the checkout, the fetch or the sha cannot be had: a
 * deploy that cannot know GitHub main must not run, or it ships nothing.
 */
export function readDeploySource(db: Database.Database, who: { userId: number | null; workspace?: string | null }, d: DeploySourceDeps = {}): DeploySourceResult {
  const repo = readDeliveryLoopSettings(db).repo
  if (!repo) return { ok: false, code: 'source_repo', why: 'the repo this server deploys (delivery_loop_repo) is not set or not valid, so GitHub main cannot be read' }
  const dir = d.dir ?? appCheckoutDir(db, repo)
  if (!plainAbs(dir) || !fs.existsSync(dir)) return { ok: false, code: 'source_checkout', why: `the app's checkout of ${repo} (${dir}) is not on disk, so GitHub main cannot be fetched` }
  let checkout: string
  try {
    checkout = toHostPath(dir, resolveHostPathMap(d.env ?? process.env))
  } catch (err) {
    return { ok: false, code: 'source_host_path', why: scrub(`the host path of the app's checkout ${dir} could not be worked out: ${(err as Error).message}`, 300) ?? '' }
  }
  if (!plainAbs(checkout)) return { ok: false, code: 'source_host_path', why: `the host path of the app's checkout (${checkout}) is not a plain absolute path` }
  let token: string | null = null
  try {
    token = (d.token ?? (() => resolveGitFetchToken({ workspace: who.workspace ?? '', assigned_user_id: who.userId, created_by: who.userId })))()
  } catch { token = null }
  if (!(d.fetch ?? ((p, t) => bestEffortFetch(p, t)))(dir, token)) {
    return { ok: false, code: 'source_fetch_failed', why: `the server could not fetch ${repo} from GitHub into its checkout ${dir} (no GitHub access, or GitHub did not answer), so the code source would not be brought up to GitHub main` }
  }
  const target = (d.originMain ?? gitOriginMain)(dir).toLowerCase()
  if (!SHA40.test(target)) return { ok: false, code: 'source_unreadable', why: `origin/main could not be read in the app's checkout ${dir} after the fetch` }
  return { ok: true, source: { target, checkout, repo } }
}

export function deploySourceFilePath(dataDir: string, id: number): string {
  return path.join(dataDir, 'dev-ops', `deploy-${id}.source.json`)
}

/** The file the host deploy watcher reads for a Dev deploy (no secret: a sha and a path). */
export function writeDeploySource(dataDir: string, id: number, s: DeploySource): void {
  const f = deploySourceFilePath(dataDir, id)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ target: s.target, checkout: s.checkout }), { mode: 0o644 })
  fs.renameSync(`${f}.tmp`, f)
}

// Tests replace the GitHub read (no network, no checkout); null restores the real one.
type Reader = (db: Database.Database, who: { userId: number | null; workspace?: string | null }) => DeploySourceResult
let readerOverride: Reader | null = null
export function setDeploySourceReaderForTests(fn: Reader | null): void { readerOverride = fn }
export function deploySourceFor(db: Database.Database, who: { userId: number | null; workspace?: string | null }): DeploySourceResult {
  return (readerOverride ?? readDeploySource)(db, who)
}
