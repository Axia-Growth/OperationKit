/**
 * jail-home — lifecycle of the per-session jail HOME, and of the secrets
 * written into it. (obj 900038)
 *
 * ## What was wrong
 *
 * `spawnInTmux` created `/tmp/cc-jail-homes/<sessionId>/` and then ran
 * `chmod 0777` on it and on its `.cc/` subdir, because the control plane and
 * the jail uid are different users and 0777 was the quick way to let the jail
 * read its wrapper. Inside that world-readable directory live:
 *
 *   - `<sid>.env` — the docker `--env-file`: EVERY injected secret, plaintext.
 *   - `<sid>.sh`  — the wrapper, whose `export KEY='value'` lines are the same
 *                   secrets again.
 *
 * Nothing deleted them. The wrapper `rm`s its own prompt + script on a clean
 * exit, but an early death (see jail-workspace.ts — `cd /workspace || exit 1`)
 * never reaches that line, and the `.env` was never removed at all. So a
 * long-lived host accumulated one world-readable plaintext credential dump per
 * dead session.
 *
 * ## What this module does
 *
 * 1. {@link createJailHome} makes the HOME and its `.cc/` **0700, owned by the
 *    jail uid**. No 0777 anywhere.
 * 2. {@link dropEnvFile} deletes the `--env-file` immediately after `docker run`
 *    returns. The daemon reads an env-file once, at container-create time, and
 *    bakes the values into the container config — so the file has no reason to
 *    outlive the `docker run` call by even a second.
 * 3. {@link scrubJailSecrets} removes the wrapper script and env file on session
 *    end, including an early death, while PRESERVING the transcripts.
 * 4. {@link cleanupJailHome} materialises the transcripts (the canonical paths
 *    are symlinks INTO this directory — see `linkTranscript`) and then removes
 *    the HOME entirely.
 * 5. {@link sweepOrphanJailHomes} deletes jail homes with no live session,
 *    older than N minutes, so a crashed control plane cannot leave them forever.
 *
 * Deletion is best-effort by design: a cleanup failure must never block a
 * session from ending. Every failure is logged.
 */
import fs from 'node:fs'
import path from 'node:path'
import { applyJailOwnership } from './jail-workspace.js'
import { sweepStaleSeatLogins } from './jail-seat-login.js'
import { JailPathError, openConfinedSync, preserveReviewShots, readTranscriptSync } from './jail-path-guard.js'

/**
 * Host root for per-session jail HOME binds (SESSION_ISOLATION=docker only).
 * One dir per session, mounted at /home/jailuser inside its own jail.
 *
 * Canonical home of this constant: `session-tmux.ts` re-exports it for the
 * existing importers.
 */
export const JAIL_HOME_ROOT = process.env.CC_JAIL_HOME_ROOT || '/tmp/cc-jail-homes'

/** Minutes after which a jail home with no live session is swept. */
export const ORPHAN_JAIL_HOME_MAX_AGE_MIN = Number(process.env.CC_JAIL_HOME_MAX_AGE_MIN || 120)

const SAFE_SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export function isSafeSessionId(sessionId: string): boolean {
  return SAFE_SESSION_NAME.test(sessionId)
}

export interface JailHomePaths {
  home: string
  scriptDir: string
  envFile: string
  scriptFile: string
  promptFile: string
  jsonl: string
  log: string
}

/** Every host-side path belonging to one jailed session. Pure. */
export function jailHomePaths(sessionId: string, root: string = JAIL_HOME_ROOT): JailHomePaths {
  if (!isSafeSessionId(sessionId)) {
    throw new Error(`jail-home: unsafe session id ${JSON.stringify(sessionId)}`)
  }
  const home = path.join(root, sessionId)
  const scriptDir = path.join(home, '.cc')
  return {
    home,
    scriptDir,
    envFile: path.join(scriptDir, `${sessionId}.env`),
    scriptFile: path.join(scriptDir, `${sessionId}.sh`),
    promptFile: path.join(scriptDir, `${sessionId}.prompt.txt`),
    jsonl: path.join(scriptDir, `${sessionId}.jsonl`),
    log: path.join(scriptDir, `${sessionId}.log`),
  }
}

/**
 * The files inside a jail home that contain plaintext credentials. Transcripts
 * are NOT in this list — they are the card's evidence and are redacted on the
 * way in (`transcript-redact-filter.ts`).
 */
export function secretFiles(sessionId: string, root: string = JAIL_HOME_ROOT): string[] {
  const p = jailHomePaths(sessionId, root)
  return [p.envFile, p.scriptFile, p.promptFile]
}

/**
 * Create the jail HOME and its `.cc/` at 0700 owned by the jail uid.
 * Replaces the old `mkdir + chmod 0777` pair.
 */
export function createJailHome(sessionId: string, root: string = JAIL_HOME_ROOT): JailHomePaths {
  const p = jailHomePaths(sessionId, root)
  fs.mkdirSync(root, { recursive: true, mode: 0o711 })
  fs.mkdirSync(p.scriptDir, { recursive: true, mode: 0o700 })
  applyJailOwnership(p.home, 'dir')
  applyJailOwnership(p.scriptDir, 'dir')
  return p
}

/** Best-effort unlink that never throws. Returns true when the file is gone. */
export function removeFile(file: string): boolean {
  try {
    fs.rmSync(file, { force: true })
    return true
  } catch (err) {
    console.warn(`[jail-home] could not remove ${file}:`, (err as Error).message)
    return false
  }
}

/**
 * Delete the docker `--env-file` as soon as `docker run` has returned.
 *
 * Safe because `--env-file` is consumed once, synchronously, by the daemon
 * during container create; the running container reads its env from its own
 * config, never from this path. Keeping the file around bought nothing and was
 * the single largest plaintext-secret exposure on the host.
 */
export function dropEnvFile(envFilePath: string | undefined): boolean {
  if (!envFilePath) return false
  return removeFile(envFilePath)
}

/**
 * Remove every plaintext-credential file for a session, keeping transcripts.
 * Idempotent, and safe to call on a session that was never jailed.
 */
export function scrubJailSecrets(sessionId: string, root: string = JAIL_HOME_ROOT): string[] {
  if (!isSafeSessionId(sessionId)) return []
  const removed: string[] = []
  for (const f of secretFiles(sessionId, root)) {
    let exists = false
    try { exists = fs.existsSync(f) } catch { exists = false }
    if (!exists) continue
    if (removeFile(f)) removed.push(f)
  }
  if (removed.length) {
    console.log(`[jail-home] scrubbed ${removed.length} credential file(s) for session ${sessionId}`)
  }
  return removed
}

/**
 * Read a session's OWN jail-side transcript (`<root>/<sid>/.cc/<sid>.<ext>`).
 *
 * The only place the opened file may really be is built from the trusted
 * jail-home root (realpath'd), the validated session id and the literal names
 * the control plane chose. Nothing the jail owns is resolved to decide what is
 * allowed, so a `.cc` folder or a transcript the jail swapped for a link to a
 * host path is refused (JailPathError) instead of read. Returns null when the
 * id is unsafe or the path would leave the root.
 */
function readOwnJailTranscript(sessionId: string, ext: 'jsonl' | 'log', root: string): Buffer | null {
  if (!isSafeSessionId(sessionId)) return null
  let rootReal: string
  try { rootReal = fs.realpathSync(root) } catch { return null }
  const name = `${sessionId}.${ext}`
  const jailPath = path.resolve(rootReal, sessionId, '.cc', name)
  if (!jailPath.startsWith(rootReal + path.sep)) return null
  const fd = openConfinedSync(jailPath, 'r', { exact: [jailPath] })
  try {
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Lines of `canonical` that `jail` does not already contain, in order. A
 * follow-up the control plane appended to the canonical file after the jail
 * file stopped being the live one must survive a merge.
 */
function linesMissingFrom(canonical: string, jail: string): string[] {
  const have = new Set(jail.split('\n').filter(l => l.trim()))
  return canonical.split('\n').filter(l => l.trim() && !have.has(l))
}

/**
 * Copy output the jail wrote back into the card's REAL canonical transcript
 * (port of public PR 189 on top of obj 904209 / #1235).
 *
 * The canonical transcript is normally a symlink onto `<home>/.cc/<name>`. When
 * that link was never made (or was replaced by a copy taken before the worker
 * wrote anything), the canonical file is a prompt-only stub while the jail file
 * holds the whole run, and deleting the home would erase it. When the jail file
 * is larger, the canonical file is rewritten as the jail content plus any
 * canonical lines the jail does not have. Returns true when it was rewritten.
 *
 * The jail-side path is never taken from the caller or from the jail: it is
 * built from the fixed jail-home root, a session id that passed
 * {@link isSafeSessionId}, and the literal file name the control plane chose,
 * then checked to still sit inside that root (see readOwnJailTranscript). Both
 * files are read through the jail-path guard, so a link the jail planted at its
 * own transcript name, or in place of its `.cc` folder, is refused and no host
 * file is ever copied into a transcript.
 */
export function recoverJailTranscript(canonicalPath: string, root: string = JAIL_HOME_ROOT): boolean {
  try {
    const name = path.basename(canonicalPath)
    const m = /^(.+)\.(jsonl|log)$/.exec(name)
    if (!m || !isSafeSessionId(m[1])) return false
    const sessionId = m[1]
    const ext = m[2] as 'jsonl' | 'log'
    const cst = fs.lstatSync(canonicalPath, { throwIfNoEntry: false } as { throwIfNoEntry: false })
    if (!cst || !cst.isFile()) return false
    let jailBytes: Buffer | null
    let canonicalBytes: Buffer
    try {
      jailBytes = readOwnJailTranscript(sessionId, ext, root)
      if (!jailBytes) return false
      canonicalBytes = readTranscriptSync(canonicalPath, { jailHomeRoot: root })
    } catch (err) {
      if (err instanceof JailPathError) {
        console.warn(`[jail-home] transcript of session ${sessionId} refused, not recovered: ${err.reason}`)
        return false
      }
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false // no jail file: nothing to recover
      throw err
    }
    if (jailBytes.length <= canonicalBytes.length) return false
    const extra = linesMissingFrom(canonicalBytes.toString('utf8'), jailBytes.toString('utf8'))
    const needsNewline = jailBytes.length > 0 && jailBytes[jailBytes.length - 1] !== 0x0a
    const body = extra.length
      ? Buffer.concat([jailBytes, Buffer.from((needsNewline ? '\n' : '') + extra.join('\n') + '\n')])
      : jailBytes
    fs.rmSync(canonicalPath, { force: true })
    fs.writeFileSync(canonicalPath, body, { mode: 0o640, flag: 'wx' })
    console.log(`[jail-home] session ${sessionId}: copied ${jailBytes.length - canonicalBytes.length} byte(s) of lost ${ext} output from the jail home into the card transcript`)
    return true
  } catch (err) {
    console.warn(`[jail-home] could not recover jail transcript for ${path.basename(canonicalPath)}:`, (err as Error).message)
    return false
  }
}

/**
 * Replace a canonical transcript symlink with a real copy of its target, so the
 * jail home can be deleted without taking the card's transcript with it.
 * A canonical path that is already a real file is left as it is, unless the
 * session's jail file holds more than it does (see {@link recoverJailTranscript}):
 * then the jail's output is copied into it first.
 *
 * obj 902465: the target is read through the jail-path guard. The jail owns
 * the `.cc/` folder the link points into, so it could have pointed it at any
 * host file; a target outside the session's own `.cc/` is refused (the link
 * is dropped and no host file is copied into the transcript dir).
 */
export function materializeTranscript(canonicalPath: string, root: string = JAIL_HOME_ROOT): boolean {
  try {
    const st = fs.lstatSync(canonicalPath, { throwIfNoEntry: false } as { throwIfNoEntry: false })
    if (st && st.isFile()) return recoverJailTranscript(canonicalPath, root)
    if (!st || !st.isSymbolicLink()) return false
    let bytes: Buffer
    try {
      bytes = readTranscriptSync(canonicalPath, { jailHomeRoot: root })
    } catch (err) {
      if (err instanceof JailPathError) {
        console.warn(`[jail-home] transcript ${canonicalPath} refused, link dropped: ${err.reason}`)
        fs.rmSync(canonicalPath, { force: true })
        return false
      }
      throw err
    }
    fs.rmSync(canonicalPath, { force: true })
    fs.writeFileSync(canonicalPath, bytes, { mode: 0o640, flag: 'wx' })
    return true
  } catch (err) {
    console.warn(`[jail-home] could not materialise transcript ${canonicalPath}:`, (err as Error).message)
    return false
  }
}

export interface CleanupJailHomeOpts {
  /** Canonical transcript paths that may be symlinks into this home. */
  transcriptPaths?: string[]
  root?: string
  /** Scrub secrets but keep the HOME (used when something still reads it). */
  keepHome?: boolean
  /**
   * The session ended with no output (no tool call, no answer). Its jail-side
   * transcript and log are rescued to the transcript folder before the HOME is
   * removed, so the error that ended it is not deleted with it.
   */
  noOutput?: boolean
  /** Where rescued files go. Default: the folder of the first transcript path. */
  transcriptDir?: string
}

/** True when `canonicalPath` is a symlink whose target is exactly `jailPath`. */
function linksTo(canonicalPath: string, jailPath: string): boolean {
  try {
    if (!fs.lstatSync(canonicalPath).isSymbolicLink()) return false
    return path.resolve(path.dirname(canonicalPath), fs.readlinkSync(canonicalPath)) === jailPath
  } catch {
    return false
  }
}

/**
 * Copy a jailed session's own `.cc/<sid>.jsonl` / `.log` to
 * `<transcriptDir>/<sid>.jail-rescue.<ext>` (0640, never overwriting), read
 * through the jail-path guard. `exts` names which of the two to rescue.
 * Returns the paths written. Never throws.
 */
export function rescueJailTranscripts(
  sessionId: string,
  transcriptDir: string,
  exts: Array<'jsonl' | 'log'>,
  root: string = JAIL_HOME_ROOT,
): string[] {
  const written: string[] = []
  if (!isSafeSessionId(sessionId)) return written
  const paths = jailHomePaths(sessionId, root)
  for (const ext of exts) {
    const src = ext === 'jsonl' ? paths.jsonl : paths.log
    try {
      if (!fs.existsSync(src)) continue
      const bytes = readOwnJailTranscript(sessionId, ext, root)
      if (!bytes || bytes.length === 0) continue
      const dest = path.join(transcriptDir, `${sessionId}.jail-rescue.${ext}`)
      fs.writeFileSync(dest, bytes, { mode: 0o640, flag: 'wx' })
      written.push(dest)
    } catch (err) {
      const why = err instanceof JailPathError ? err.reason : (err as Error).message
      console.warn(`[jail-home] could not rescue ${src}: ${why}`)
    }
  }
  return written
}

/**
 * Full end-of-session cleanup: materialise transcripts, scrub the credential
 * files, then remove the HOME. Never throws.
 */
export function cleanupJailHome(sessionId: string, opts: CleanupJailHomeOpts = {}): boolean {
  const root = opts.root ?? JAIL_HOME_ROOT
  if (!isSafeSessionId(sessionId)) return false
  const { home } = jailHomePaths(sessionId, root)
  let exists = false
  try { exists = fs.existsSync(home) } catch { return false }
  if (!exists) return false

  // Which of the jail-side files the canonical transcript paths really point
  // at. A link that was never made (or points elsewhere) means the session's
  // output lives ONLY in this HOME, so it must be rescued before removal.
  const transcriptPaths = opts.transcriptPaths ?? []
  const paths = jailHomePaths(sessionId, root)
  const unlinked = (['jsonl', 'log'] as const).filter(ext => {
    const jailPath = ext === 'jsonl' ? paths.jsonl : paths.log
    return !transcriptPaths.some(p => linksTo(p, jailPath))
  })
  for (const p of transcriptPaths) materializeTranscript(p, root)
  // A jailed reviewer's screenshots live in this HOME; keep a checked copy so
  // the review poll can still upload them after the HOME is gone.
  preserveReviewShots(sessionId, root)
  scrubJailSecrets(sessionId, root)
  const rescueDir = opts.transcriptDir ?? (transcriptPaths[0] ? path.dirname(transcriptPaths[0]) : undefined)
  const toRescue: Array<'jsonl' | 'log'> = opts.noOutput ? ['jsonl', 'log'] : [...unlinked]
  if (rescueDir && toRescue.length > 0) {
    const rescued = rescueJailTranscripts(sessionId, rescueDir, toRescue, root)
    if (rescued.length > 0) {
      const why = opts.noOutput ? 'session ended with no output' : 'transcript link was never made'
      console.warn(`[jail-home] session ${sessionId}: ${why}; kept jail output as ${rescued.join(', ')}`)
    }
  }
  if (opts.keepHome) return true
  try {
    fs.rmSync(home, { recursive: true, force: true })
    console.log(`[jail-home] removed jail home for session ${sessionId}`)
    return true
  } catch (err) {
    console.warn(`[jail-home] could not remove jail home ${home}:`, (err as Error).message)
    return false
  }
}

export interface SweepResult {
  scanned: number
  removed: string[]
  skippedLive: string[]
}

/**
 * Remove jail homes that belong to no live session and are older than
 * `maxAgeMin`. A control plane that was SIGKILLed mid-session never runs
 * `cleanupJailHome`, so without this a crash leaves a plaintext env file on
 * disk indefinitely.
 *
 * `liveSessionIds` is passed in rather than read from the registry so the
 * sweeper stays pure enough to unit-test; the poller supplies the real set.
 */
export function sweepOrphanJailHomes(opts: {
  liveSessionIds: Iterable<string>
  maxAgeMin?: number
  root?: string
  now?: number
  /** obj 900372 — canonical transcript dir whose symlinks point INTO a jail home. */
  transcriptDir?: string
} ): SweepResult {
  const root = opts.root ?? JAIL_HOME_ROOT
  const maxAgeMs = (opts.maxAgeMin ?? ORPHAN_JAIL_HOME_MAX_AGE_MIN) * 60_000
  const now = opts.now ?? Date.now()
  const live = new Set(opts.liveSessionIds)
  const out: SweepResult = { scanned: 0, removed: [], skippedLive: [] }

  let entries: string[]
  try {
    entries = fs.readdirSync(root)
  } catch {
    return out // root does not exist on a tmux-mode host — nothing to sweep
  }
  for (const name of entries) {
    if (!isSafeSessionId(name)) continue
    out.scanned++
    if (live.has(name)) { out.skippedLive.push(name); continue }
    const dir = path.join(root, name)
    let mtime: number
    try {
      const st = fs.statSync(dir)
      if (!st.isDirectory()) continue
      mtime = st.mtimeMs
    } catch { continue }
    if (now - mtime < maxAgeMs) continue
    // obj 900372 — the canonical TRANSCRIPT_DIR entries are symlinks into this
    // home. A session whose death the control plane never observed (it was
    // spawned before a restart) reaches here with its transcript still a
    // symlink; removing the home without materialising it erased the card's
    // whole timeline (#900371: empty timeline, session_count 0).
    if (opts.transcriptDir) {
      for (const ext of ['jsonl', 'log']) materializeTranscript(path.join(opts.transcriptDir, `${name}.${ext}`), root)
    }
    // Scrub first: if the recursive remove fails (a file the control plane does
    // not own), the credentials are still gone.
    scrubJailSecrets(name, root)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      out.removed.push(name)
    } catch (err) {
      console.warn(`[jail-home] sweep could not remove ${dir}:`, (err as Error).message)
    }
  }
  if (out.removed.length) {
    console.log(`[jail-home] sweep removed ${out.removed.length} orphaned jail home(s): ${out.removed.join(', ')}`)
  }
  return out
}

// ── Throttled sweep entry point (poll loop) ──

let lastSweepAt = 0
/** Floor between sweeps. The poll loop ticks every 3s; scanning /tmp that often
 *  would be pure syscall noise for a condition that changes on the order of hours. */
export const SWEEP_INTERVAL_MS = Number(process.env.CC_JAIL_HOME_SWEEP_MS || 10 * 60_000)

/**
 * Called from the poll loop's hygiene pass. No-ops unless jail mode is on and
 * SWEEP_INTERVAL_MS has elapsed. Never throws.
 */
export function sweepOrphanJailHomesThrottled(opts: {
  enabled: boolean
  liveSessionIds: Iterable<string>
  now?: number
  transcriptDir?: string
}): SweepResult | null {
  if (!opts.enabled) return null
  const now = opts.now ?? Date.now()
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return null
  lastSweepAt = now
  const liveIds = [...opts.liveSessionIds]
  // obj 902436: per-card seat-login copies (a Google sign-in) go too, once unused.
  try { sweepStaleSeatLogins({ liveSessionIds: liveIds, now }) } catch { /* never blocks the home sweep */ }
  try {
    return sweepOrphanJailHomes({ liveSessionIds: liveIds, now, transcriptDir: opts.transcriptDir })
  } catch (err) {
    console.warn('[jail-home] orphan sweep failed:', (err as Error).message)
    return null
  }
}

/** Test-only: forget the throttle so the next call sweeps. */
export function __resetJailHomeSweepThrottleForTests(): void {
  lastSweepAt = 0
}
