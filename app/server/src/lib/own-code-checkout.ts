/**
 * Which GitHub repo is this server's OWN checkout a clone of? (obj 905250, loop L-57)
 *
 * `selfRepo()` (services/auto-deploy.ts) answers "which repo may a merge event
 * self-deploy" from HARNESS_REPO / the `install_harness_repo` setting. That is
 * a deploy switch an operator sets on purpose, and on an install where it was
 * never filled in it still holds the shipped placeholder
 * ("your-org/operationkit"), which no workspace owns. That is the right answer
 * for auto-deploy, chat deploy, auto-merge and the trial merge rule (nothing
 * deploys until someone sets it) and this file changes none of them.
 *
 * A READ-ONLY question ("is this the workspace that works on the install's own
 * code?") has a ground truth that needs no operator setting: the `origin`
 * remote of the checkout the server is running from (`CC_REPO_DIR`, the same
 * directory `scripts/self-deploy.sh` updates). This helper reads that one
 * value from `.git/config` on disk: no `git` process, no network, no write.
 *
 * It returns only a strict `owner/repo` slug (lower-cased), never the URL, so
 * a credential embedded in a remote URL can never leave this function.
 * Anything it cannot read or parse is '' (the caller then matches nothing).
 *
 * Callers: `wakeMayReadDeployRecords` (lib/high-agency-wake-scope.ts), and
 * (obj 905279) the merged-PR path and the missed-merge sweep, ONLY to write a
 * 'skipped' deploy record for a merge in this repo that the deploy setting
 * ignores (`isOwnCheckoutRepo` in services/merged-pr-finish.ts,
 * `catchupRepos` in services/merged-pr-catchup.ts).
 * Do not use it to decide a deploy or a merge.
 */
import fs from 'fs'
import path from 'path'
import { SELF_DEPLOY_REPO_DIR } from '../services/auto-deploy.js'

const SLUG = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/
const MAX_CONFIG_BYTES = 256 * 1024

/** The directory of the server's own checkout: `CC_REPO_DIR` read at call time, else the directory the deploy script updates. */
export function ownCheckoutDir(env: NodeJS.ProcessEnv = process.env): string {
  return (env.CC_REPO_DIR || '').trim() || SELF_DEPLOY_REPO_DIR
}

/** A github.com remote URL → "owner/repo" (lower-case), or '' for anything else. */
export function githubSlugOfRemoteUrl(url: string | null | undefined): string {
  const raw = String(url || '').trim()
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw) ||
    /^(?:[^@/\s]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw)
  if (!m) return ''
  const slug = `${m[1]}/${m[2]}`.toLowerCase()
  return SLUG.test(slug) && !slug.includes('..') ? slug : ''
}

/** Path of the git config that holds the remotes of `repoDir` (a normal clone or a linked worktree). */
function gitConfigPath(repoDir: string): string | null {
  const dotGit = path.join(repoDir, '.git')
  const st = fs.statSync(dotGit)
  if (st.isDirectory()) return path.join(dotGit, 'config')
  // A linked worktree: `.git` is a file "gitdir: <dir>", whose `commondir` names the main `.git`.
  const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
  if (!m) return null
  const gitDir = path.resolve(repoDir, m[1].trim())
  const commonFile = path.join(gitDir, 'commondir')
  const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir
  return path.join(common, 'config')
}

/** The `url` of `[remote "origin"]` in a git config text, or ''. */
export function originUrlOfGitConfig(text: string): string {
  let inOrigin = false
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]\s*$/.exec(line)
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim())
      continue
    }
    if (!inOrigin) continue
    const kv = /^\s*url\s*=\s*(.*?)\s*$/i.exec(line)
    if (kv) return kv[1].replace(/^"(.*)"$/, '$1')
  }
  return ''
}

/**
 * "owner/repo" of the `origin` remote of the server's own checkout, or '' when
 * the checkout, its config or a github.com origin cannot be read.
 */
export function ownCheckoutOriginRepo(repoDir: string = ownCheckoutDir()): string {
  try {
    const file = gitConfigPath(repoDir)
    if (!file) return ''
    if (fs.statSync(file).size > MAX_CONFIG_BYTES) return ''
    return githubSlugOfRemoteUrl(originUrlOfGitConfig(fs.readFileSync(file, 'utf8')))
  } catch {
    return ''
  }
}
