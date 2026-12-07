/**
 * jail-seat-login — give a sandboxed session a seat login dir it can READ
 * (obj 902436).
 *
 * ## What was wrong
 *
 * A Neon (Antigravity / Google AI) seat keeps agy's file-stored Google sign-in
 * under the seat HOME's `~/.gemini`. That HOME belongs to the app user (ccuser,
 * uid 1001) and agy writes its token 0600 inside 0700 dirs. `seatJailMount`
 * bind-mounted that LIVE dir straight into the jail, which runs as uid 1000
 * (`session-jail` `--user 1000:1000`). So inside the jail agy got EACCES on
 * its own token, decided it was signed out, and started an interactive Google
 * sign-in that cannot finish with no browser: card #902434 died after ~70 s
 * with "authentication failed or timed out".
 *
 * ## What this module does
 *
 * Instead of binding the live dir, {@link stageSeatLoginForJail} copies it
 * into a per-CARD staging dir and hands every copied entry to the jail uid
 * through the shared owner helper (`applyJailOwnership`: dirs 0700, files 0600,
 * owned 1000:1000 when the control plane is root). The jail binds the copy.
 *
 *   - The live seat dir is only READ. Its owner, modes and contents never
 *     change, so the seat's sign-in is never rewritten and host-side agy runs
 *     (tmux mode, `agy models`, the sign-in check) keep working as ccuser.
 *   - Per card, not per session: on every session start each seat file is
 *     copied over the stage when it is NEWER than the stage's copy (so a fresh
 *     sign-in reaches the next session, while a token agy refreshed inside
 *     this card's jail is not overwritten by an older one), and files that
 *     exist only in the stage — agy's own conversation state from an earlier
 *     session of this card — are kept, so `agy --conversation <id>` still
 *     resumes on a follow-up. Nothing is ever written back to the seat.
 *   - Symlinks are never followed, on either side. A symlink in the seat dir is
 *     skipped (it could point anywhere on the host); a symlink or wrong-typed
 *     entry the jail planted in the stage is removed and replaced, never
 *     written through or chowned through.
 *   - No contents are logged, only counts.
 *   - {@link sweepStaleSeatLogins} removes a stage after
 *     ORPHAN_SEAT_LOGIN_MAX_AGE_MIN with no session start and no live session.
 *
 * Only seats whose mount asks for it (`SeatMount.copyForJailUser`, set by
 * `seatJailMount` for the Antigravity seat) take this path. Codex / Grok seat
 * mounts are unchanged.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { applyJailOwnership, type JailOwnershipOps } from './jail-workspace.js'

/** Host root for per-card seat-login stages. Same /tmp host-path mapping as the jail homes. */
export const JAIL_SEAT_LOGIN_ROOT = process.env.CC_JAIL_SEAT_LOGIN_ROOT || '/tmp/cc-jail-seat-logins'

/** Minutes after the last session start before an unused stage is swept (default 24 h). */
export const ORPHAN_SEAT_LOGIN_MAX_AGE_MIN = Number(process.env.CC_JAIL_SEAT_LOGIN_MAX_AGE_MIN || 1440)

/** A single file bigger than this is not copied (agy's login + state files are small). */
export const SEAT_LOGIN_MAX_FILE_BYTES = 32 * 1024 * 1024
/** utimes round-trips through float seconds, so a copied mtime can land up to ~1 µs low. */
const MTIME_SLACK_MS = 1
/** Directory depth limit, so a pathological tree cannot recurse forever. */
export const SEAT_LOGIN_MAX_DEPTH = 12

/** Root-owned marker in the stage dir (outside the bound login dir): the last session that used it. */
export const STAGE_SESSION_MARKER = 'last-session'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export interface StagedSeatMount {
  source: string
  target: string
}

export interface StageSeatLoginResult {
  mount: StagedSeatMount
  /** The per-card stage dir (contains the marker and the login dir). */
  stageDir: string
  copied: number
  /** Stage files already as new as the seat's (unchanged, or rewritten by agy inside the jail). */
  kept: number
  skipped: number
}

/** `<root>/<objectiveId>-<hash of the seat login dir>`. Pure. */
export function seatLoginStageDir(
  objectiveId: string | number,
  seatSource: string,
  root: string = JAIL_SEAT_LOGIN_ROOT,
): string {
  const id = String(objectiveId)
  if (!SAFE_ID.test(id)) throw new Error(`jail-seat-login: invalid objective id ${JSON.stringify(id)}`)
  const seat = createHash('sha256').update(path.resolve(seatSource)).digest('hex').slice(0, 12)
  return path.join(root, `${id}-${seat}`)
}

/** lstat that returns null instead of throwing. */
function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p) } catch { return null }
}

/**
 * Make `dir` a REAL directory (never a symlink, never a file). Anything else at
 * that path is removed first; removing a symlink removes only the link.
 */
function ensureRealDir(dir: string, mode: number): void {
  const st = lstatOrNull(dir)
  if (st && (st.isSymbolicLink() || !st.isDirectory())) fs.rmSync(dir, { recursive: true, force: true })
  if (!st || st.isSymbolicLink() || !st.isDirectory()) fs.mkdirSync(dir, { mode })
}

/** Read a regular file without following a symlink at its last component. */
function readNoFollow(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { return fs.readFileSync(fd) } finally { fs.closeSync(fd) }
}

/**
 * Write `bytes` as a NEW regular file at `dest`: whatever was there (a file, a
 * planted symlink, a dir) is removed first, and the create is exclusive, so
 * the write can never land on another path.
 */
function writeFresh(dest: string, bytes: Buffer): void {
  const st = lstatOrNull(dest)
  if (st) fs.rmSync(dest, { recursive: true, force: true })
  fs.writeFileSync(dest, bytes, { mode: 0o600, flag: 'wx' })
}

function copyTree(
  src: string,
  dest: string,
  depth: number,
  ops: JailOwnershipOps | undefined,
  counts: { copied: number; kept: number; skipped: number },
): void {
  ensureRealDir(dest, 0o700)
  let names: string[] = []
  try { names = fs.readdirSync(src) } catch { names = [] }
  for (const name of names) {
    const from = path.join(src, name)
    const to = path.join(dest, name)
    const st = lstatOrNull(from)
    if (!st || st.isSymbolicLink()) { counts.skipped++; continue }
    if (st.isDirectory()) {
      if (depth >= SEAT_LOGIN_MAX_DEPTH) { counts.skipped++; continue }
      copyTree(from, to, depth + 1, ops, counts)
      continue
    }
    if (!st.isFile() || st.size > SEAT_LOGIN_MAX_FILE_BYTES) { counts.skipped++; continue }
    // The newer copy wins: a seat signed in again (newer seat file) reaches the
    // card; a file agy rewrote inside this card's jail since (newer stage file,
    // e.g. a refreshed access token) is kept. A stage entry that is not a
    // regular file (a planted symlink, a dir) is always replaced.
    const have = lstatOrNull(to)
    if (have && have.isFile() && !have.isSymbolicLink() && have.mtimeMs >= st.mtimeMs - MTIME_SLACK_MS) { counts.kept++; continue }
    try {
      writeFresh(to, readNoFollow(from))
      // Carry the seat file's mtime, so "unchanged since the last copy" compares
      // equal (within MTIME_SLACK_MS: utimes takes float seconds and loses sub-ms digits).
      try { fs.utimesSync(to, st.atime, st.mtime) } catch { /* best effort */ }
      applyJailOwnership(to, 'jail-write', ops)
      counts.copied++
    } catch (err) {
      counts.skipped++
      console.warn(`[jail-seat-login] could not stage ${name}:`, (err as Error).message)
    }
  }
  applyJailOwnership(dest, 'dir', ops)
}

/**
 * Copy a seat's login dir into this card's stage, hand it to the jail uid and
 * return the bind the jail should use instead of the live dir.
 *
 * Call it BEFORE the jail starts (after any previous jail of this card is
 * gone), so nothing inside a jail can race the copy. Throws when the seat's
 * login dir is missing or not a real directory: the session must fail with a
 * clear reason, not start agy signed out.
 */
export function stageSeatLoginForJail(opts: {
  objectiveId: string | number
  sessionId: string
  mount: { source: string; target: string }
  root?: string
  /** Test seam for the owner helper. */
  ops?: JailOwnershipOps
}): StageSeatLoginResult {
  const { objectiveId, sessionId, mount, ops } = opts
  const root = opts.root ?? JAIL_SEAT_LOGIN_ROOT
  if (!SAFE_ID.test(sessionId)) throw new Error(`jail-seat-login: invalid session id ${JSON.stringify(sessionId)}`)
  if (!path.isAbsolute(mount.source)) throw new Error('jail-seat-login: seat login dir must be an absolute path')
  const srcStat = lstatOrNull(mount.source)
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`jail-seat-login: the seat's login dir (${path.basename(mount.source)}) is missing or not a directory — sign the seat in again`)
  }

  const stageDir = seatLoginStageDir(objectiveId, mount.source, root)
  // Root and stage stay control-plane owned: enterable, not listable. Only the
  // login dir below is handed to the jail uid.
  fs.mkdirSync(root, { recursive: true, mode: 0o711 })
  ensureRealDir(stageDir, 0o711)
  try { fs.chmodSync(stageDir, 0o711) } catch { /* best effort */ }
  writeFresh(path.join(stageDir, STAGE_SESSION_MARKER), Buffer.from(`${sessionId}\n`))
  // The sweep reads the stage dir's mtime as "last used".
  const now = new Date()
  try { fs.utimesSync(stageDir, now, now) } catch { /* best effort */ }

  const loginDir = path.join(stageDir, path.basename(mount.target))
  const counts = { copied: 0, kept: 0, skipped: 0 }
  copyTree(mount.source, loginDir, 0, ops, counts)
  console.log(
    `[jail-seat-login] obj ${objectiveId} session ${sessionId}: staged seat login ${path.basename(mount.target)} ` +
    `for the jail user (${counts.copied} file(s) copied, ${counts.kept} already current, ${counts.skipped} skipped)`,
  )
  return { mount: { source: loginDir, target: mount.target }, stageDir, ...counts }
}

export interface SeatLoginSweepResult {
  scanned: number
  removed: string[]
}

/**
 * Remove stages whose last session start is older than `maxAgeMin` and whose
 * last session is not live. Never throws.
 */
export function sweepStaleSeatLogins(opts: {
  liveSessionIds: Iterable<string>
  maxAgeMin?: number
  root?: string
  now?: number
}): SeatLoginSweepResult {
  const root = opts.root ?? JAIL_SEAT_LOGIN_ROOT
  const maxAgeMs = (opts.maxAgeMin ?? ORPHAN_SEAT_LOGIN_MAX_AGE_MIN) * 60_000
  const now = opts.now ?? Date.now()
  const live = new Set(opts.liveSessionIds)
  const out: SeatLoginSweepResult = { scanned: 0, removed: [] }
  let entries: string[]
  try { entries = fs.readdirSync(root) } catch { return out }
  for (const name of entries) {
    if (!SAFE_ID.test(name)) continue
    const dir = path.join(root, name)
    const st = lstatOrNull(dir)
    if (!st || !st.isDirectory()) continue
    out.scanned++
    if (now - st.mtimeMs < maxAgeMs) continue
    let last = ''
    try { last = fs.readFileSync(path.join(dir, STAGE_SESSION_MARKER), 'utf8').trim() } catch { last = '' }
    if (last && live.has(last)) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      out.removed.push(name)
    } catch (err) {
      console.warn(`[jail-seat-login] sweep could not remove ${dir}:`, (err as Error).message)
    }
  }
  if (out.removed.length) console.log(`[jail-seat-login] sweep removed ${out.removed.length} stale seat-login stage(s)`)
  return out
}
