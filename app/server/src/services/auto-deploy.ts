// Auto-deploy on merge (obj-1955) — the deploy-lag killer.
//
// The 2026-06-28 incidents all traced back to the same root: merges land on main
// but nothing deploys, so the live checkout drifts many commits behind and a single
// manual deploy then ships a big, risky batch (and fixes sit dark in the meantime).
//
// This closes the loop: when a PR merges to the command-center's OWN main, trigger a
// health-gated self-deploy so each merge goes live in a small batch that self-verifies
// and AUTO-ROLLS-BACK on failure (scripts/self-deploy.sh, obj-1955 health-gate).
//
// Ships DARK behind settings.auto_deploy_enabled (default '0'). While off, a merge is
// logged as a DRY-RUN ("WOULD auto-deploy") and nothing happens — arm it by flipping
// the setting to '1' (mirrors auto_merge_enabled / auto_remediation_enabled).
//
// Safety:
//  - Scoped to the SELF repo only (we can only self-deploy the command-center).
//  - main only (base ref).
//  - Debounced via a TTL lockfile so a burst of merges coalesces to one deploy (each
//    deploy fast-forwards to LATEST origin/main, so the first deploy already covers
//    the burst). The deploy itself is health-gated + auto-rolls-back.
//  - Spawned DETACHED so it survives the very server restart it triggers.

import { spawn } from 'child_process'
import fs from 'fs'
import type { Database } from 'better-sqlite3'
import { resolveHarnessRepo } from '../lib/install-defaults.js'

/** The only repo we can self-deploy (this install's own source): HARNESS_REPO env →
 * settings → '' (obj 900803 — unset means no merge event ever self-deploys). */
export function selfRepo(): string {
  return resolveHarnessRepo()
}
const REPO_DIR = process.env.CC_REPO_DIR || '/home/operator/projects/operationkit'
const SELF_DEPLOY_SH = `${REPO_DIR}/scripts/self-deploy.sh`
const LOCK = process.env.CC_AUTO_DEPLOY_LOCK || '/tmp/cc-auto-deploy.lock'
const DEBOUNCE_MS = 180_000 // a burst of merges within ~3min coalesces to one deploy

/** obj 901393: the chat deploy tool runs the SAME script and shares this lock + window. */
export const SELF_DEPLOY_SCRIPT = SELF_DEPLOY_SH
export const SELF_DEPLOY_REPO_DIR = REPO_DIR
export const DEPLOY_DEBOUNCE_MS = DEBOUNCE_MS

/** How long ago the shared deploy lock was written (ms), or null when there is none. */
export function deployLockAgeMs(now: number = Date.now()): number | null {
  try {
    return Math.max(0, now - fs.statSync(LOCK).mtimeMs)
  } catch {
    return null
  }
}

/** Write the shared deploy lock (best-effort), so auto-deploy and chat deploy debounce each other. */
export function writeDeployLock(reason: string, now: number = Date.now()): void {
  try {
    fs.writeFileSync(LOCK, `${now}\n${reason}\n`)
  } catch {
    /* lock is best-effort */
  }
}

/** Owner switch — settings.auto_deploy_enabled='1' OR env CC_AUTO_DEPLOY. Default OFF.
 *  Read at call time so it arms/disarms instantly. Fail-safe: unreadable → off. */
export function isAutoDeployEnabled(db: Database, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CC_AUTO_DEPLOY || '').trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'auto_deploy_enabled'").get() as
      | { value?: string }
      | undefined
    return row?.value === '1' || row?.value === 'true'
  } catch {
    return false
  }
}

/** Pure predicate: does this merged-PR event target the self-deploy path? */
export function shouldAutoDeploy(input: { repo?: string | null; baseRef?: string | null }): boolean {
  const self = selfRepo()
  return !!self && input.repo === self && input.baseRef === 'main'
}

/**
 * Why the self-deploy script cannot be run, or null when it can.
 *
 * Audit N29 (29 Nov 2026): `scripts/self-deploy.sh` is stripped from the
 * public/sync tree (scripts/oss-strip-paths.txt), and `CC_REPO_DIR` may point
 * at a checkout that does not have it. Spawning `bash <missing file>` "succeeds"
 * (the child exits 127 later, detached and unobserved), so the old code logged
 * "triggered" for a deploy that never ran. Check first and refuse clearly.
 */
export function selfDeployScriptProblem(scriptPath: string = SELF_DEPLOY_SH): string | null {
  try {
    const st = fs.statSync(scriptPath)
    if (!st.isFile()) return `${scriptPath} is not a file`
    fs.accessSync(scriptPath, fs.constants.R_OK)
    return null
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return `${scriptPath} does not exist (set CC_REPO_DIR to the live checkout that has scripts/self-deploy.sh)`
    return `${scriptPath} cannot be read: ${err instanceof Error ? err.message : String(err)}`
  }
}

export type AutoDeployOutcome =
  | 'triggered'
  | 'debounced'
  | 'script-missing'
  | 'lock-unreadable'
  | 'lock-write-failed'
  | 'spawn-error'

/** Host-touching pieces of triggerAutoDeploy. Tests replace them. */
export interface AutoDeployDeps {
  scriptPath: string
  lockPath: string
  repoDir: string
  spawnDeploy: (scriptPath: string, repoDir: string) => void
}

function defaultSpawnDeploy(scriptPath: string, repoDir: string): void {
  const child = spawn('bash', [scriptPath, 'both'], {
    detached: true, // survive the server restart this deploy will trigger
    stdio: 'ignore',
    cwd: repoDir,
    env: process.env,
  })
  child.unref()
}

/** Fire a detached, health-gated self-deploy. Debounced (skips if a deploy ran within
 *  DEBOUNCE_MS). `now` is injectable for tests. Returns the decision, never throws.
 *
 *  FAILS CLOSED (audit N11/N29): every error on the way to the spawn means NO deploy
 *  and a logged reason — a missing script, a lock that cannot be read for any reason
 *  other than "not there yet", a lock that cannot be written (the debounce would be
 *  lost, so a burst of merges would each deploy), or a spawn error. */
export function triggerAutoDeploy(
  reason: string,
  now: number = Date.now(),
  overrides: Partial<AutoDeployDeps> = {},
): { triggered: boolean; reason: AutoDeployOutcome; detail?: string } {
  const d: AutoDeployDeps = {
    scriptPath: SELF_DEPLOY_SH,
    lockPath: LOCK,
    repoDir: REPO_DIR,
    spawnDeploy: defaultSpawnDeploy,
    ...overrides,
  }
  const missing = selfDeployScriptProblem(d.scriptPath)
  if (missing) {
    console.error(`[auto-deploy] NOT deployed (${reason}) — self-deploy script unavailable: ${missing}`)
    return { triggered: false, reason: 'script-missing', detail: missing }
  }
  try {
    const st = fs.statSync(d.lockPath)
    if (now - st.mtimeMs < DEBOUNCE_MS) {
      console.log(`[auto-deploy] skipped (${reason}) — a deploy ran <${Math.round(DEBOUNCE_MS / 1000)}s ago; it covers latest main`)
      return { triggered: false, reason: 'debounced' }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[auto-deploy] NOT deployed (${reason}) — deploy lock ${d.lockPath} unreadable: ${msg}`)
      return { triggered: false, reason: 'lock-unreadable', detail: msg }
    }
    /* no lock yet — proceed */
  }
  try {
    fs.writeFileSync(d.lockPath, `${now}\n${reason}\n`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[auto-deploy] NOT deployed (${reason}) — deploy lock ${d.lockPath} could not be written, so the debounce cannot hold: ${msg}`)
    return { triggered: false, reason: 'lock-write-failed', detail: msg }
  }
  try {
    d.spawnDeploy(d.scriptPath, d.repoDir)
    console.log(`[auto-deploy] triggered health-gated self-deploy (${reason})`)
    return { triggered: true, reason: 'triggered' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[auto-deploy] spawn failed:', msg)
    return { triggered: false, reason: 'spawn-error', detail: msg }
  }
}
