/**
 * session-git — the ONE way the control plane runs git inside a card worktree.
 * (obj 902465, port of audit #901945 / N2)
 *
 * ## Why
 *
 * A card worktree (`/tmp/cc-worktree-<id>`) is written by the session that
 * works the card — in jail mode, an untrusted process. Plain
 * `git -C <worktree> status` as root lets that process choose the repository:
 * it can replace the `.git` pointer file with a `.git/` directory whose
 * `config` sets `core.fsmonitor = <command>` (or a hook), and git runs that
 * command as root on the next status. The host's global
 * `safe.directory '*'` switched off git's own "dubious ownership" refusal, so
 * nothing stopped it.
 *
 * ## The runner
 *
 *  1. **Pointer validated against the trusted repo.** The common git dir is
 *     read from the TRUSTED project checkout, then `checkWorktreePointer`
 *     (fs only, no git) proves `<worktree>/.git` is a pointer file to this
 *     worktree's own admin dir under `<common>/worktrees/`. Anything else
 *     (a `.git/` directory, a link, a pointer into another repo) is refused
 *     and git never runs.
 *  2. **Git dir pinned.** `--git-dir=<adminDir> --work-tree=<worktree>` and
 *     `GIT_COMMON_DIR=<common>`, so git never reads `<worktree>/.git` or the
 *     admin dir's `commondir` redirect (both session-writable).
 *  3. **Nothing executable from config.** `-c core.fsmonitor=false
 *     -c core.hooksPath=/dev/null` on the command line (highest precedence),
 *     system and global config ignored (`GIT_CONFIG_NOSYSTEM`,
 *     `GIT_CONFIG_GLOBAL=/dev/null`), every inherited `GIT_*` dropped.
 *  4. **Not root.** When the control plane is root it runs git as the
 *     worktree's owner (the session user), or `nobody` for a root-owned tree.
 *
 * Any NEW control-plane git call against a card worktree uses
 * {@link runSessionGitSync}. Git against the TRUSTED project checkout (e.g.
 * `git -C <projectDir> worktree add`) is not a session git call.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { checkWorktreePointer, resolveCommonDir } from './worktree-gitdir.js'

export class SessionGitRefused extends Error {
  readonly code = 'SESSION_GIT_REFUSED'
  constructor(readonly worktreePath: string, readonly reason: string) {
    super(`session-git: refused ${worktreePath}: ${reason}`)
  }
}

export const NOBODY_UID = 65534
export const NOBODY_GID = 65534

/** Flags that stop git from running anything a session could have planted. */
export const SESSION_GIT_SAFE_CONFIG: readonly string[] = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.sshCommand=false',
  '-c', 'protocol.allow=never',
]

export interface SessionGitTarget {
  worktree: string
  adminDir: string
  commonDir: string
}

/**
 * Validate `worktreePath` against the TRUSTED project checkout. Returns the
 * pinned dirs, or a refusal reason. fs only (plus one git call on the trusted
 * project dir to find its common dir).
 */
export function resolveSessionGitTarget(
  worktreePath: string,
  projectDir: string | null | undefined,
  commonDirOverride?: string,
): { ok: true; target: SessionGitTarget } | { ok: false; reason: string } {
  if (!worktreePath || !path.isAbsolute(worktreePath)) return { ok: false, reason: 'worktree path is not absolute' }
  if (!projectDir && !commonDirOverride) return { ok: false, reason: 'no trusted project checkout to validate against' }
  const worktree = worktreePath.replace(/\/+$/, '') || '/'
  try {
    const st = fs.lstatSync(worktree)
    if (!st.isDirectory()) return { ok: false, reason: 'worktree is not a real directory' }
  } catch {
    return { ok: false, reason: 'worktree does not exist' }
  }
  const commonDir = commonDirOverride ?? resolveCommonDir(projectDir as string)
  const state = checkWorktreePointer(worktree, commonDir)
  if (!state.ok) return { ok: false, reason: `${state.reason}: ${state.detail}` }
  try {
    if (!fs.lstatSync(state.adminDir).isDirectory()) return { ok: false, reason: 'admin dir is not a real directory' }
  } catch {
    return { ok: false, reason: 'admin dir is missing' }
  }
  return { ok: true, target: { worktree, adminDir: state.adminDir, commonDir: state.commonDir } }
}

export interface SessionGitPlan {
  argv: string[]
  env: NodeJS.ProcessEnv
  uid?: number
  gid?: number
}

/**
 * Pure: the exact argv / env / uid for one git call. `runningUid` and
 * `ownerOf` are injectable for tests.
 */
export function planSessionGit(
  target: SessionGitTarget,
  args: readonly string[],
  opts: {
    baseEnv?: NodeJS.ProcessEnv
    runningUid?: number | null
    ownerOf?: (p: string) => { uid: number; gid: number } | null
  } = {},
): SessionGitPlan {
  const base = opts.baseEnv ?? process.env
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith('GIT_')) continue // GIT_DIR, GIT_CONFIG_*, GIT_EXEC_PATH, ... — none are ours
    env[k] = v
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_COMMON_DIR = target.commonDir
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_ASKPASS = '/bin/false'
  env.GIT_PAGER = 'cat'
  env.GIT_EDITOR = 'true'
  env.HOME = '/nonexistent'
  delete env.XDG_CONFIG_HOME

  const argv = [
    ...SESSION_GIT_SAFE_CONFIG,
    // Global config is ignored, so name the ONE tree this call may touch;
    // ownership is still enforced by running as its owner (below).
    '-c', `safe.directory=${target.worktree}`,
    `--git-dir=${target.adminDir}`,
    `--work-tree=${target.worktree}`,
    ...args,
  ]

  const runningUid = opts.runningUid !== undefined
    ? opts.runningUid
    : (typeof process.getuid === 'function' ? process.getuid() : null)
  const plan: SessionGitPlan = { argv, env }
  if (runningUid === 0) {
    const owner = (opts.ownerOf ?? defaultOwnerOf)(target.worktree)
    if (owner && owner.uid !== 0) {
      plan.uid = owner.uid
      plan.gid = owner.gid
    } else {
      plan.uid = NOBODY_UID
      plan.gid = NOBODY_GID
    }
  }
  return plan
}

function defaultOwnerOf(p: string): { uid: number; gid: number } | null {
  try {
    const st = fs.lstatSync(p)
    return { uid: st.uid, gid: st.gid }
  } catch {
    return null
  }
}

export interface RunSessionGitOpts {
  timeoutMs?: number
  /** Testing hook: the trusted common dir instead of asking the project checkout. */
  commonDir?: string
}

/**
 * Run git in a card worktree, hardened (see the module comment). Returns
 * stdout. Throws {@link SessionGitRefused} when the worktree does not validate
 * (git is never started), or git's own error when the command fails.
 */
export function runSessionGitSync(
  worktreePath: string,
  projectDir: string | null | undefined,
  args: readonly string[],
  opts: RunSessionGitOpts = {},
): string {
  const resolved = resolveSessionGitTarget(worktreePath, projectDir, opts.commonDir)
  if (!resolved.ok) throw new SessionGitRefused(worktreePath, resolved.reason)
  const plan = planSessionGit(resolved.target, args)
  return execFileSync('git', plan.argv, {
    cwd: resolved.target.worktree,
    env: plan.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(plan.uid !== undefined ? { uid: plan.uid, gid: plan.gid } : {}),
  })
}

/** `(cwd, args) => stdout` bound to one trusted project, for injectable runners. */
export function sessionGitRunner(projectDir: string | null | undefined, opts: RunSessionGitOpts = {}) {
  return (worktreePath: string, args: string[]): string => runSessionGitSync(worktreePath, projectDir, args, opts)
}
