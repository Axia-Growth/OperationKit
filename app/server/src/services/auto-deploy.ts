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
//
// Visibility (obj 904895): `triggerAutoDeploy` itself only logs — it writes no
// row anywhere, so a run of merges through THIS path left `dev_deploy_status` /
// the deploy list showing a stale record from whichever other deploy path ran
// last. `recordingSpawnDeploy` + `settleAutoDeploys` below close that gap by
// writing into the SAME `dev_ops_deploys` table every other deploy path already
// uses (no second table). See the section near the bottom of this file.

import { execFileSync, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Database } from 'better-sqlite3'
import { resolveHarnessRepo } from '../lib/install-defaults.js'
import { scrub, writeDevOpsAudit } from './dev-ops/audit.js'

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
 * Why a merged PR is NOT on the self-deploy path because of the repo name (obj
 * 905168, L-57). Purely descriptive: it never changes what `shouldAutoDeploy`
 * returns and is only read AFTER that predicate has already said no.
 *  - 'self-repo-unknown': this install has no own-repo name at all.
 *  - 'near-miss': the names differ only by letter case or surrounding spaces
 *    (almost certainly this install's own repo, mistyped in the setting).
 *  - 'other-repo': plainly another repo.
 *  - null: the names match (the base branch is what ruled it out).
 */
export type SelfRepoMismatch = 'self-repo-unknown' | 'near-miss' | 'other-repo'
export function selfRepoMismatch(payloadRepo: string | null | undefined, self: string = selfRepo()): SelfRepoMismatch | null {
  const repo = payloadRepo ?? ''
  if (!self) return 'self-repo-unknown'
  if (repo === self) return null
  if (repo.trim().toLowerCase() === self.trim().toLowerCase()) return 'near-miss'
  return 'other-repo'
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

// ── Visibility: the webhook auto-deploy writes a dev_ops_deploys record (obj 904895) ──
//
// Every other deploy path (Dev / decision / delivery-loop via dev-ops/deploy.ts,
// chat deploy via chat-deploy.ts) writes a `dev_ops_deploys` row that
// `dev_deploy_status` and the deploy list read. This path did not: `triggerAutoDeploy`
// above only logs. `recordingSpawnDeploy` is a `spawnDeploy` override for
// `triggerAutoDeploy` — it is only called once the script exists and the debounce
// has passed (never for a skipped-by-gate or debounced merge), so the record is
// written exactly when a deploy really starts. It writes ONE 'started' row into the
// SAME table (bot_slug = AUTO_DEPLOY_BOT_SLUG; no new schema) and captures the
// script's own log + exit code (self-deploy.sh writes neither on its own);
// `settleAutoDeploys` (run from the existing dev-ops tick) turns that into
// deployed / unchanged / failed with a plain reason.

export const AUTO_DEPLOY_BOT_SLUG = 'auto-deploy'
const AUTO_DEPLOY_DIR = process.env.CC_AUTO_DEPLOY_DIR || path.join(os.tmpdir(), 'cc-auto-deploys')
/** A started row with no exit file after this long is reported failed (reconciler backstop). */
export const AUTO_DEPLOY_RESULT_TIMEOUT_MS = 20 * 60_000

export interface AutoDeployRecordInput {
  prNumber: number | null
  fromSha: string | null
  toSha: string | null
  reason: string
}

/** The row's `detail` text — names the source, so the deploy list reads "auto (PR merged)". */
export function autoDeployDetail(input: Pick<AutoDeployRecordInput, 'prNumber' | 'reason'>): string {
  const pr = input.prNumber != null ? `PR #${input.prNumber}` : 'a merge'
  return `source: auto (PR merged); ${pr} merged to main. ${input.reason}`.trim()
}

/** HEAD of a checkout. Never throws — null when it cannot be read. */
function readGitHead(repoDir: string): string | null {
  try {
    return execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** Insert the one 'started' row for a real auto-deploy attempt. Exported for tests. */
export function insertAutoDeployRecord(db: Database, input: AutoDeployRecordInput): number {
  return Number(
    db
      .prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, from_sha, to_sha, detail) VALUES (?, 'started', 'starting', ?, ?, ?)")
      .run(AUTO_DEPLOY_BOT_SLUG, input.fromSha, input.toSha, scrub(autoDeployDetail(input), 500)).lastInsertRowid,
  )
}

export interface RecordingSpawnContext {
  db: Database
  prNumber: number | null
  toSha: string | null
  reason: string
  /** Injectable for tests; defaults to reading HEAD of the repo dir being deployed. */
  gitHead?: (repoDir: string) => string | null
  /** Injectable for tests; defaults to AUTO_DEPLOY_DIR. */
  dir?: string
  /** obj 905025: called once the 'started' row exists, so the caller never also writes a 'skipped' row for this merge. */
  onRecorded?: (id: number) => void
}

/**
 * A `spawnDeploy` override for `triggerAutoDeploy`'s `overrides`. Writes the
 * 'started' record, then spawns the same script `defaultSpawnDeploy` would —
 * wrapped so its log and exit code land in files `settleAutoDeploys` can read
 * (self-deploy.sh captures neither on its own).
 */
export function recordingSpawnDeploy(ctx: RecordingSpawnContext): (scriptPath: string, repoDir: string) => void {
  return (scriptPath: string, repoDir: string) => {
    const fromSha = (ctx.gitHead ?? readGitHead)(repoDir)
    const id = insertAutoDeployRecord(ctx.db, { prNumber: ctx.prNumber, fromSha, toSha: ctx.toSha, reason: ctx.reason })
    ctx.onRecorded?.(id)
    const dir = ctx.dir ?? AUTO_DEPLOY_DIR
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* best effort — a failed mkdir surfaces below as an unreadable log on settle */
    }
    const logPath = path.join(dir, `${id}.log`)
    const exitPath = path.join(dir, `${id}.exit`)
    try {
      const child = spawn(
        'bash',
        ['-c', 'bash "$0" "$1" > "$2" 2>&1; code=$?; echo "$code" > "$3.tmp" && mv "$3.tmp" "$3"', scriptPath, 'both', logPath, exitPath],
        { detached: true, stdio: 'ignore', cwd: repoDir, env: process.env },
      )
      child.unref()
    } catch (err) {
      ctx.db
        .prepare("UPDATE dev_ops_deploys SET status = 'failed', detail = ?, finished_at = datetime('now') WHERE id = ?")
        .run(scrub(`the self-deploy script could not be started: ${(err as Error).message}`, 500), id)
      throw err // triggerAutoDeploy's own catch still reports this call as spawn-error
    }
  }
}

// ── Visibility: a merged-PR auto-deploy that does NOT start (obj 905025) ──
//
// obj 904895 wrote a record only when the script really starts. Every other
// ending (switch off, script missing, debounce, lock trouble, a gate that says
// "not this merge", a check that could not be read) left a log line at most, so
// nobody could tell from the app why a merge did not go live. Each of those now
// writes ONE finished row: status 'skipped', to_sha = the merge commit, detail =
// "source: auto (PR merged); PR #N. Not deployed: <reason in plain words>".
//
// This is a record only. It changes no skip rule and starts nothing. A 'skipped'
// row is finished from the moment it is written (finished_at set), and the
// readers that ask "is a deploy running / did one just finish" leave it out
// (services/dev-ops/deploy.ts, services/delivery-loop/deploy.ts), so it can
// never block or delay a real deploy.

export const AUTO_DEPLOY_SKIPPED_STATUS = 'skipped'

/** Plain-words reasons for the gate branches in routes/github-webhook.ts. */
export const AUTO_DEPLOY_SKIP_REASONS = {
  switchOff: 'auto-deploy is switched off on this server (dry run). Merged, not live until a person deploys.',
  productionIssue: (cardId: number) =>
    `this PR fixes production-issue card #${cardId}, and a fix filed from a production signal never auto-deploys. Merged, not live until a person deploys.`,
  codeHealth: 'this is a code-health PR, and a code-health merge is never a deploy. Merged, not live until the owner deploys.',
  quietMerge: 'this PR was merged quietly by the decision gate (safe PR), which is PR only. Merged, not live until a person deploys.',
  grantMerge: (gm: { bot: string; grantId: number; objectiveId?: number | null; workspace?: string | null }) =>
    `the bot "${gm.bot}" merged this PR under merge grant #${gm.grantId}${gm.objectiveId ? ` (card #${gm.objectiveId})` : ''}, and no active deploy grant from the same admin covers that bot in ` +
    `${gm.workspace ? `workspace "${gm.workspace}"` : 'its workspace'}. Merged, not live until the owner deploys.`,
  lookupError: (what: string) => `a deploy check could not be read (${what}), and an unreadable check fails closed. Merged, not live until a person deploys.`,
  codeHealthLookupError: 'the server could not tell whether this is a code-health PR, and an unreadable check fails closed. Merged, not live until a person deploys.',
  triggerCheckFailed: (message: string) => `the auto-deploy check stopped with an error (${message}). Nothing was deployed. Merged, not live until a person deploys.`,
  // obj 905168 (L-57): the install has no own-repo name, so the merge was never
  // considered for a deploy. Said in the record instead of leaving no trace.
  selfRepoUnknown: (payloadRepo: string) =>
    `this install does not know its own repo (install_harness_repo / HARNESS_REPO not set), so the merge in "${payloadRepo}" was not considered for a deploy. ` +
    'Merged, not live until a person deploys.',
  selfRepoNearMiss: (payloadRepo: string, self: string) =>
    `the merge came from "${payloadRepo}", but this install's own repo is set to "${self}" (install_harness_repo / HARNESS_REPO). ` +
    'The two differ only by letter case or spaces, so the merge was not considered for a deploy. Merged, not live until a person deploys.',
  // obj 905279 (L-57): the merge is in the repo the server's own checkout was
  // cloned from, but the deploy setting names another repo (on the live install,
  // the shipped placeholder). Before, this was "plainly another repo" and left
  // no record at all, for every merge.
  selfRepoSettingMismatch: (payloadRepo: string, self: string) =>
    `the merge came from "${payloadRepo}", the repo this server's own checkout runs from, but this install's own repo is set to "${self}" ` +
    '(install_harness_repo / HARNESS_REPO), so the merge was not considered for a deploy. Merged, not live until a person deploys.',
} as const

/**
 * The plain-words reason for a `triggerAutoDeploy` result that did not start the
 * script, or null when it did start. `spawn-error` here means the start failed
 * BEFORE the 'started' row was written; when the row exists the caller keeps
 * that row (it is already set to failed) and writes no skipped row.
 */
export function autoDeploySkipReason(result: { triggered: boolean; reason: AutoDeployOutcome | string; detail?: string }): string | null {
  if (result.triggered) return null
  const detail = result.detail ? `: ${result.detail}` : ''
  const tail = ' Merged, not live until a person deploys.'
  switch (result.reason) {
    case 'script-missing':
      return `the deploy script was not found at the expected path${detail}.${tail}`
    case 'debounced':
      return `another deploy wrote the shared deploy lock less than ${Math.round(DEBOUNCE_MS / 1000)} seconds ago, so this merge did not start its own (debounce).`
    case 'lock-unreadable':
      return `the deploy lock could not be read${detail}.${tail}`
    case 'lock-write-failed':
      return `the deploy lock could not be written, so the debounce could not hold${detail}.${tail}`
    case 'spawn-error':
      return `the deploy could not be started, and it failed before a deploy record was written${detail}.${tail}`
    default:
      return `the deploy did not start (${String(result.reason)})${detail}.${tail}`
  }
}

/** The 'skipped' row's `detail`: source, PR number, then the reason. */
export function autoDeploySkipDetail(input: { prNumber: number | null; reason: string }): string {
  const pr = input.prNumber != null ? `PR #${input.prNumber}` : 'a merge'
  return `source: auto (PR merged); ${pr}. Not deployed: ${input.reason}`.trim()
}

export interface AutoDeploySkipInput {
  prNumber: number | null
  /** The merge commit. */
  toSha: string | null
  /** Why the deploy did not start, in plain words. */
  reason: string
}

/**
 * Write the one 'skipped' row for a merged PR whose auto-deploy did not start.
 * Returns the row id, or null when nothing was written. Never throws: a record
 * that cannot be written is logged, and the webhook carries on exactly as before.
 *
 * One row per merge and reason: two hooks (repo and organisation) deliver the
 * same event, and GitHub may redeliver after a restart has emptied the in-process
 * duplicate guard, so an identical skipped row (same commit, same detail) is not
 * written twice.
 */
export function recordAutoDeploySkip(db: Database, input: AutoDeploySkipInput): number | null {
  try {
    const detail = scrub(autoDeploySkipDetail(input), 500)
    const same = db
      .prepare("SELECT id FROM dev_ops_deploys WHERE bot_slug = ? AND status = 'skipped' AND to_sha IS ? AND detail IS ? ORDER BY id DESC LIMIT 1")
      .get(AUTO_DEPLOY_BOT_SLUG, input.toSha, detail) as { id: number } | undefined
    if (same) return null
    return Number(
      db
        .prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, to_sha, detail, finished_at) VALUES (?, 'skipped', 'skipped', ?, ?, datetime('now'))")
        .run(AUTO_DEPLOY_BOT_SLUG, input.toSha, detail).lastInsertRowid,
    )
  } catch (err) {
    // Constant format string: the commit and PR number are only ever arguments.
    console.error(
      '[auto-deploy] could not write the skipped deploy record for merge commit %s (%s): %s',
      input.toSha ? input.toSha.slice(0, 40) : 'unknown',
      input.prNumber != null ? `PR #${input.prNumber}` : 'no PR number',
      err instanceof Error ? err.message : String(err),
    )
    return null
  }
}

interface SelfDeployOutcome {
  status: 'deployed' | 'unchanged' | 'rolled_back' | 'failed'
  detail: string
}

/** Decide a finished self-deploy.sh run's outcome from its exit code, log and the
 *  checkout's current HEAD. Pure — mirrors self-deploy.sh's own exit codes (0 ok,
 *  2 down + rollback failed, 3 main moved; a rollback leaves "AUTO-ROLLED-BACK" in
 *  the log). */
function decideSelfDeployOutcome(input: { exitCode: number; log: string; headNow: string | null; fromSha: string | null; toSha: string | null }): SelfDeployOutcome {
  const { exitCode, log, headNow, fromSha, toSha } = input
  const short = (s: string | null) => (s ? s.slice(0, 12) : 'unknown')
  if (exitCode === 0) {
    if (toSha && headNow && headNow !== toSha) {
      return { status: 'failed', detail: `The script finished, but the live checkout is at ${short(headNow)}, not the expected ${short(toSha)}.` }
    }
    if (fromSha && toSha && fromSha === toSha) {
      return { status: 'unchanged', detail: `Nothing new to deploy: commit ${short(toSha)} before and after.` }
    }
    return { status: 'deployed', detail: `Live at ${short(toSha ?? headNow)}.` }
  }
  if (/AUTO-ROLLED-BACK/.test(log)) {
    return { status: 'rolled_back', detail: `The server did not come back healthy, so it was rolled back to ${short(fromSha)}. Nothing from this deploy is live.` }
  }
  if (exitCode === 3 || /\[main-moved\]/.test(log)) {
    return { status: 'failed', detail: 'origin/main moved again before the script ran (a newer merge landed in between), so nothing was deployed for this one; the newer merge triggers its own deploy.' }
  }
  if (exitCode === 2) {
    return { status: 'failed', detail: 'The server did not come back after the deploy and the rollback did not recover it. It needs a person now.' }
  }
  return { status: 'failed', detail: `The self-deploy script stopped with exit code ${exitCode}.` }
}

/**
 * Settle every `started` auto-deploy whose self-deploy.sh has finished (or timed
 * out): read its captured log + exit code, decide deployed / unchanged / rolled_back
 * / failed, write the row and an audit line. Run from the existing dev-ops tick
 * (`services/dev-ops/tick.ts`), so this needs no new background timer. Never throws.
 */
export function settleAutoDeploys(
  db: Database,
  now: () => number = Date.now,
  opts: { dir?: string; gitHead?: (repoDir: string) => string | null; repoDir?: string } = {},
): number[] {
  const dir = opts.dir ?? AUTO_DEPLOY_DIR
  const gitHead = opts.gitHead ?? readGitHead
  const repoDir = opts.repoDir ?? REPO_DIR
  const rows = db
    .prepare("SELECT id, from_sha, to_sha, created_at FROM dev_ops_deploys WHERE bot_slug = ? AND status = 'started' ORDER BY id")
    .all(AUTO_DEPLOY_BOT_SLUG) as Array<{ id: number; from_sha: string | null; to_sha: string | null; created_at: string }>
  const settled: number[] = []
  for (const row of rows) {
    const exitPath = path.join(dir, `${row.id}.exit`)
    const logPath = path.join(dir, `${row.id}.log`)
    let exitCode: number | null = null
    try {
      const raw = fs.readFileSync(exitPath, 'utf8').trim()
      if (/^\d+$/.test(raw)) exitCode = Number(raw)
    } catch {
      exitCode = null
    }
    let decided: SelfDeployOutcome
    if (exitCode == null) {
      const createdMs = Date.parse(row.created_at.replace(' ', 'T') + (row.created_at.endsWith('Z') ? '' : 'Z'))
      if (!Number.isFinite(createdMs) || now() - createdMs < AUTO_DEPLOY_RESULT_TIMEOUT_MS) continue
      decided = { status: 'failed', detail: `No result from the self-deploy script after ${Math.round(AUTO_DEPLOY_RESULT_TIMEOUT_MS / 60_000)} minutes.` }
    } else {
      let log = ''
      try {
        log = fs.readFileSync(logPath, 'utf8')
      } catch {
        log = ''
      }
      let headNow: string | null = null
      try {
        headNow = gitHead(repoDir)
      } catch {
        headNow = null
      }
      decided = decideSelfDeployOutcome({ exitCode, log, headNow, fromSha: row.from_sha, toSha: row.to_sha })
    }
    const clean = scrub(decided.detail, 4000)
    const res = db
      .prepare("UPDATE dev_ops_deploys SET status = ?, detail = ?, finished_at = datetime('now') WHERE id = ? AND status = 'started'")
      .run(decided.status, clean, row.id)
    if (res.changes === 0) continue
    try {
      writeDevOpsAudit({
        bot_slug: AUTO_DEPLOY_BOT_SLUG,
        action: 'deploy_settled',
        target: `deploy #${row.id}`,
        outcome: decided.status === 'deployed' ? 'done' : decided.status === 'unchanged' ? 'no_change' : decided.status === 'rolled_back' ? 'rolled_back' : 'failed',
        code: decided.status,
        detail: clean,
      })
    } catch {
      /* audit is best-effort, same as the other settle paths */
    }
    settled.push(row.id)
  }
  return settled
}
