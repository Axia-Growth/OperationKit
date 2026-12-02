/**
 * session-git — the ONE way the control plane runs git inside a card's
 * worktree. (obj 901945, Neon audit N2)
 *
 * ## The gap
 *
 * A card's worktree (`/tmp/cc-worktree-<id>`) belongs to the SESSION: in jail
 * mode it is the jail's rw `/workspace`, in tmux mode it is owned by `ccuser`.
 * Its `.git` is a one-line pointer file the session can rewrite — or replace
 * with a whole `.git` directory of its own, carrying its own `config`
 * (`core.fsmonitor`, `core.hooksPath`, aliases, …) and `hooks/`.
 *
 * The control plane runs as root and used to run plain `git -C <worktree> …`
 * there after a session had stopped: the spend guard's WIP checkpoint (`add`,
 * `commit`, `merge --abort`, and an `rm` of whatever `--git-path index.lock`
 * printed), the reviewer's tree-SHA probe, and the worktree reaper — which even
 * derived the repo it then ran `git worktree remove` in FROM that pointer.
 * `ensureWorktree` also sets the global `safe.directory '*'`, so git's own
 * "dubious ownership" refusal never fired. Net effect: root followed a
 * session-controlled pointer into a session-chosen git dir and honoured its
 * config.
 *
 * ## The rule
 *
 * Root never runs git on a session's say-so. Every control-plane git call that
 * targets a session worktree goes through {@link planSessionGit}, which:
 *
 *   1. takes the repo's common git dir from the TRUSTED project checkout
 *      (never from the worktree), and validates the worktree's pointer against
 *      it with plain fs reads (`checkWorktreePointer`): the pointer must name
 *      this repo's registered admin dir for THIS worktree, and the admin dir
 *      must resolve (after symlinks) inside `<commonDir>/worktrees/`. A pointer
 *      that leaves the repo — a host path, a dir inside the worktree, another
 *      card's admin dir — is REFUSED, not followed;
 *   2. pins the git dirs explicitly (`--git-dir`, `--work-tree`,
 *      `GIT_COMMON_DIR`), so the `.git` file in the worktree is never read by
 *      git at all, and strips every inherited `GIT_*` variable that could
 *      redirect it;
 *   3. disables everything git can EXECUTE from repo state: hooks
 *      (`core.hooksPath=/dev/null`), `core.fsmonitor`, and system/global config
 *      (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), which also drops
 *      the global `safe.directory '*'` for these calls;
 *   4. never runs as root: when the control plane is root, git runs as the
 *      worktree's owner (the uid the session itself runs as — the jail uid or
 *      `ccuser`), or `nobody` if the worktree is somehow root-owned. Git for a
 *      session gets the session's privileges, never more.
 */
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { checkWorktreePointer, resolveCommonDir } from './worktree-gitdir.js'

/** Thrown when a session worktree's git state cannot be trusted. Nothing ran. */
export class SessionGitRefused extends Error {
  readonly code = 'SESSION_GIT_REFUSED'
  constructor(message: string) {
    super(message)
    this.name = 'SessionGitRefused'
  }
}

/** A session worktree plus the TRUSTED common git dir of the repo it was cut from. */
export interface SessionGitTarget {
  worktreePath: string
  /** `<project>/.git`, resolved from the project checkout — never from the worktree. */
  commonDir: string
}

export interface SessionGitPlan {
  /** Full git argv (pinned dirs + hardening + the caller's args). */
  args: string[]
  env: NodeJS.ProcessEnv
  cwd: string
  /** Set only when the control plane is root: the uid/gid git drops to. */
  uid?: number
  gid?: number
  adminDir: string
}

/** uid/gid of `nobody` — used when a worktree is root-owned (never run as root). */
export const SESSION_GIT_FALLBACK_UID = 65534
export const SESSION_GIT_FALLBACK_GID = 65534

/**
 * Inherited env that could point git somewhere other than the pinned dirs, or
 * make it run a program. Removed before every session git call.
 */
const REDIRECTING_GIT_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*|EXEC_PATH|EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|EDITOR|SEQUENCE_EDITOR|PAGER|PROXY_COMMAND|TEMPLATE_DIR)$/

/** `-c` flags that switch off every way git executes something from repo state. */
export function sessionGitHardeningArgs(target: { worktreePath: string; adminDir: string; commonDir: string }): string[] {
  return [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.sshCommand=false',
    '-c', 'protocol.ext.allow=never',
    // Global config (and its `safe.directory '*'`) is not read for these calls;
    // these exact, already-validated paths are the only ones git may accept.
    '-c', `safe.directory=${target.worktreePath}`,
    '-c', `safe.directory=${target.adminDir}`,
    '-c', `safe.directory=${target.commonDir}`,
  ]
}

/** Process env for a session git call: inherited, minus every redirecting `GIT_*`, plus the pins. */
export function sessionGitEnv(base: NodeJS.ProcessEnv, commonDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (REDIRECTING_GIT_ENV.test(k)) continue
    env[k] = v
  }
  env.GIT_COMMON_DIR = commonDir
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * The uid/gid a session git call runs as. Null when the control plane is not
 * root (it then already lacks root's power, and cannot switch uid anyway).
 */
export function sessionGitRunAs(
  worktreePath: string,
  deps: { getuid?: () => number; stat?: (p: string) => { uid: number; gid: number } } = {},
): { uid: number; gid: number } | null {
  const getuid = deps.getuid ?? (typeof process.getuid === 'function' ? process.getuid : () => -1)
  if (getuid() !== 0) return null
  let owner: { uid: number; gid: number }
  try {
    owner = (deps.stat ?? fs.statSync)(worktreePath)
  } catch {
    return { uid: SESSION_GIT_FALLBACK_UID, gid: SESSION_GIT_FALLBACK_GID }
  }
  if (owner.uid === 0) return { uid: SESSION_GIT_FALLBACK_UID, gid: SESSION_GIT_FALLBACK_GID }
  return { uid: owner.uid, gid: owner.gid === 0 ? SESSION_GIT_FALLBACK_GID : owner.gid }
}

function strip(p: string): string {
  return p.replace(/\/+$/, '') || '/'
}

function within(p: string, root: string): boolean {
  return p === root || p.startsWith(root + '/')
}

/**
 * Validate `target` and build the hardened git call, or throw
 * {@link SessionGitRefused}. Pure apart from fs reads of the pointer.
 */
export function planSessionGit(
  target: SessionGitTarget,
  args: string[],
  deps: { env?: NodeJS.ProcessEnv; getuid?: () => number; stat?: (p: string) => { uid: number; gid: number } } = {},
): SessionGitPlan {
  const worktreePath = strip(path.resolve(target.worktreePath))
  const commonDir = strip(path.resolve(target.commonDir))
  if (within(commonDir, worktreePath)) {
    throw new SessionGitRefused(`common git dir ${commonDir} is inside the session worktree ${worktreePath}`)
  }
  const state = checkWorktreePointer(worktreePath, commonDir)
  if (!state.ok) {
    throw new SessionGitRefused(`untrusted git pointer in ${worktreePath} (${state.reason}): ${state.detail}`)
  }
  // checkWorktreePointer compares paths lexically. Resolve symlinks too, so a
  // symlinked admin dir cannot lead outside `<commonDir>/worktrees/`.
  let realAdmin: string, realWorktrees: string
  try {
    realAdmin = fs.realpathSync(state.adminDir)
    realWorktrees = fs.realpathSync(path.join(commonDir, 'worktrees'))
  } catch (err) {
    throw new SessionGitRefused(`cannot resolve git admin dir for ${worktreePath}: ${(err as Error).message}`)
  }
  if (path.dirname(realAdmin) !== realWorktrees) {
    throw new SessionGitRefused(`git admin dir ${state.adminDir} resolves outside ${commonDir}/worktrees`)
  }
  const pinned = { worktreePath, adminDir: state.adminDir, commonDir }
  const runAs = sessionGitRunAs(worktreePath, deps)
  return {
    args: [`--git-dir=${state.adminDir}`, `--work-tree=${worktreePath}`, ...sessionGitHardeningArgs(pinned), ...args],
    env: sessionGitEnv(deps.env ?? process.env, commonDir),
    cwd: worktreePath,
    ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
    adminDir: state.adminDir,
  }
}

export interface SessionGitExecOpts {
  timeoutMs?: number
  maxBuffer?: number
}

/** Run a hardened session git call synchronously; returns stdout. Throws on refusal or non-zero exit. */
export function runSessionGitSync(target: SessionGitTarget, args: string[], opts: SessionGitExecOpts = {}): string {
  const plan = planSessionGit(target, args)
  return execFileSync('git', plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    uid: plan.uid,
    gid: plan.gid,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** Async {@link runSessionGitSync}. */
export function runSessionGit(target: SessionGitTarget, args: string[], opts: SessionGitExecOpts = {}): Promise<string> {
  let plan: SessionGitPlan
  try {
    plan = planSessionGit(target, args)
  } catch (err) {
    return Promise.reject(err)
  }
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      plan.args,
      {
        cwd: plan.cwd,
        env: plan.env,
        uid: plan.uid,
        gid: plan.gid,
        encoding: 'utf8',
        timeout: opts.timeoutMs ?? 30_000,
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout ?? ''))),
    )
  })
}

/**
 * The trusted target for a project checkout + one of its worktrees. The common
 * dir comes from `git -C <projectDir>` (the operator's checkout), never from
 * the worktree. Null when `projectDir` IS the worktree (nothing to anchor on).
 */
export function sessionGitTarget(projectDir: string, worktreePath: string): SessionGitTarget | null {
  const project = strip(path.resolve(projectDir))
  const wt = strip(path.resolve(worktreePath))
  if (within(project, wt) || within(wt, project)) return null
  return { worktreePath: wt, commonDir: resolveCommonDir(project) }
}
