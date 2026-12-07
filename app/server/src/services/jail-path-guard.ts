/**
 * jail-path-guard — the control plane reads (and appends to) files a jailed
 * session controls only after checking the file it ACTUALLY opened.
 * (obj 902465, port of audit #901945 / N1)
 *
 * ## Why
 *
 * In jail mode the canonical transcript `<TRANSCRIPT_DIR>/<sid>.jsonl` is a
 * symlink into the session's own HOME (`<JAIL_HOME_ROOT>/<sid>/.cc/<sid>.jsonl`,
 * see `linkTranscript` in session-tmux.ts). The jail owns that `.cc/` folder,
 * so it can swap the file (or the folder) for a symlink to any host path. A
 * root reader that just calls `fs.readFileSync(canonical)` then reads — and an
 * appender writes to — whatever the jail chose: `/etc/shadow`, the secrets
 * master key, a cron file. The reviewer's `<screenshots>` list had the same
 * shape: paths straight from a transcript, read as root and uploaded to a
 * PUBLIC storage bucket.
 *
 * ## The rule
 *
 * 1. Open with `O_NONBLOCK` (a FIFO can never hang the poll loop) and never
 *    with a bare `O_CREAT` (that would create the target of a dangling link).
 * 2. Check the OPENED fd, not the path: `fstat` must be a regular file with a
 *    single link, and `/proc/self/fd/<fd>` must name exactly one of the
 *    expected real paths. A path check before the open is only an early exit;
 *    the fd check is what closes the race.
 * 3. The expected paths are built from TRUSTED roots only (the transcript dir,
 *    `realpath(JAIL_HOME_ROOT)`), joined with the literal names the control
 *    plane itself chose. Nothing under a jail-owned folder is ever realpath'd
 *    to decide what is allowed.
 *
 * Any NEW host-side reader of a jail transcript uses the transcript helpers
 * below. Any reader of a reviewer screenshot uses {@link readReviewShotSync}.
 */
import fs from 'node:fs'
import path from 'node:path'
import { JAIL_HOME_ROOT, isSafeSessionId } from './jail-home.js'

export class JailPathError extends Error {
  readonly code = 'JAIL_PATH_REFUSED'
  constructor(readonly filePath: string, readonly reason: string) {
    super(`jail-path-guard: refused ${filePath}: ${reason}`)
  }
}

export type GuardMode = 'r' | 'a'

const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0

function realOrResolved(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

/** Where the opened fd really points. null when the OS cannot tell us. */
function fdRealPath(fd: number): string | null {
  try {
    const p = fs.readlinkSync(`/proc/self/fd/${fd}`)
    return p.startsWith('/') ? p : null
  } catch {
    return null
  }
}

/**
 * Where an opened file may really be: an exact path, or anywhere strictly
 * under one of `under` (a trusted directory the caller built itself).
 */
export interface AllowedPaths {
  exact?: readonly string[]
  under?: readonly string[]
}

function toAllowed(expected: readonly string[] | AllowedPaths): AllowedPaths {
  return Array.isArray(expected) ? { exact: expected as readonly string[] } : (expected as AllowedPaths)
}

export function isAllowedRealPath(real: string, allowed: AllowedPaths): boolean {
  if (allowed.exact?.includes(real)) return true
  return (allowed.under ?? []).some(dir => real.startsWith(dir.replace(/\/+$/, '') + '/'))
}

function checkFd(fd: number, filePath: string, expected: AllowedPaths): fs.Stats {
  const st = fs.fstatSync(fd)
  if (!st.isFile()) throw new JailPathError(filePath, 'not a regular file')
  if (st.nlink > 1) throw new JailPathError(filePath, 'file has more than one hard link')
  const real = fdRealPath(fd)
  if (real !== null) {
    if (!isAllowedRealPath(real, expected)) throw new JailPathError(filePath, `opened file is ${real}, outside the allowed location`)
    return st
  }
  // No /proc (not Linux): fall back to matching the opened inode against the
  // resolved path. Weaker against a race, never weaker than the old code.
  const resolved = realOrResolved(filePath)
  if (!isAllowedRealPath(resolved, expected)) throw new JailPathError(filePath, `resolves to ${resolved}, outside the allowed location`)
  let rs: fs.Stats
  try { rs = fs.statSync(resolved) } catch { throw new JailPathError(filePath, 'could not re-check the opened file') }
  if (rs.dev !== st.dev || rs.ino !== st.ino) throw new JailPathError(filePath, 'file changed while it was being opened')
  return st
}

/**
 * Open `filePath` and prove the opened file is a regular, singly-linked file
 * whose real path is one of `expected`. Returns the fd (caller closes it).
 * Mode `a` opens for append and creates the file only with `O_EXCL`, which
 * refuses any symlink (dangling or not) at that path.
 */
export function openConfinedSync(filePath: string, mode: GuardMode, allowedIn: readonly string[] | AllowedPaths): number {
  if (!path.isAbsolute(filePath)) throw new JailPathError(filePath, 'not an absolute path')
  const expected = toAllowed(allowedIn)
  // Early exit only (the fd check below is the real gate): never even open a
  // path that already resolves somewhere else, so a link to a device file has
  // no side effect.
  try {
    const pre = fs.realpathSync(filePath)
    if (!isAllowedRealPath(pre, expected)) throw new JailPathError(filePath, `resolves to ${pre}, outside the allowed location`)
  } catch (err) {
    if (err instanceof JailPathError) throw err
    // ENOENT etc: let the open below report it.
  }
  let fd: number
  if (mode === 'r') {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NONBLOCK)
  } else {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | O_NONBLOCK
    try {
      fd = fs.openSync(filePath, flags)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      fd = fs.openSync(filePath, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o640)
    }
  }
  try {
    checkFd(fd, filePath, expected)
    return fd
  } catch (err) {
    try { fs.closeSync(fd) } catch { /* already closed */ }
    throw err
  }
}

// ── Transcripts ──────────────────────────────────────────────────────────────

export interface TranscriptGuardOpts {
  /** Host root of the per-session jail HOMEs. Default `JAIL_HOME_ROOT`. */
  jailHomeRoot?: string
}

const TRANSCRIPT_EXT = /\.(jsonl|log)$/

/**
 * The only real places a transcript at `filePath` may resolve to: the file
 * itself in its own (trusted) folder, or — when it is the canonical link of a
 * jailed session (`<sid>.jsonl` / `<sid>.log`, linked into `.cc/`) — a file
 * inside THAT session's own jail HOME. Never another session's HOME, never
 * anywhere else on the host.
 */
export function transcriptAllowedPaths(filePath: string, opts: TranscriptGuardOpts = {}): AllowedPaths {
  const abs = path.resolve(filePath)
  const base = path.basename(abs)
  const exact = [path.join(realOrResolved(path.dirname(abs)), base)]
  const under: string[] = []
  const sid = base.replace(TRANSCRIPT_EXT, '')
  if (sid !== base && isSafeSessionId(sid)) {
    const root = realOrResolved(opts.jailHomeRoot ?? JAIL_HOME_ROOT)
    under.push(path.join(root, sid))
  }
  return { exact, under }
}

export function openTranscriptSync(filePath: string, mode: GuardMode = 'r', opts: TranscriptGuardOpts = {}): number {
  return openConfinedSync(filePath, mode, transcriptAllowedPaths(filePath, opts))
}

function readAllFromFd(fd: number, start = 0): { buf: Buffer<ArrayBuffer>; size: number } {
  const size = fs.fstatSync(fd).size
  const from = Math.max(0, Math.min(start, size))
  const len = size - from
  const buf: Buffer<ArrayBuffer> = Buffer.alloc(len)
  let off = 0
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, from + off)
    if (n <= 0) break
    off += n
  }
  return { buf: off === len ? buf : Buffer.from(buf.subarray(0, off)), size }
}

/** Whole transcript (guarded). Throws like `fs.readFileSync` (ENOENT) or JailPathError. */
export function readTranscriptSync(filePath: string, opts?: TranscriptGuardOpts): Buffer
export function readTranscriptSync(filePath: string, encoding: BufferEncoding, opts?: TranscriptGuardOpts): string
export function readTranscriptSync(
  filePath: string,
  encOrOpts?: BufferEncoding | TranscriptGuardOpts,
  maybeOpts?: TranscriptGuardOpts,
): Buffer | string {
  const encoding = typeof encOrOpts === 'string' ? encOrOpts : undefined
  const opts = (typeof encOrOpts === 'object' ? encOrOpts : maybeOpts) ?? {}
  const fd = openTranscriptSync(filePath, 'r', opts)
  try {
    const { buf } = readAllFromFd(fd)
    return encoding ? buf.toString(encoding) : buf
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Bytes from `start` to EOF plus the size the read was taken at (guarded).
 * The incremental scanners use the size as their next offset.
 */
export function readTranscriptFromSync(filePath: string, start: number, opts?: TranscriptGuardOpts): { buf: Buffer; size: number } {
  const fd = openTranscriptSync(filePath, 'r', opts)
  try {
    return readAllFromFd(fd, start)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Append to a transcript (guarded; never follows a link outside the session).
 * `chmod` is applied to the OPENED file (fchmod), never by path — a path chmod
 * as root follows a link just like a path read does.
 */
export function appendTranscriptSync(
  filePath: string,
  data: string | Uint8Array,
  opts: TranscriptGuardOpts & { chmod?: number } = {},
): void {
  const fd = openTranscriptSync(filePath, 'a', opts)
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    if (opts.chmod !== undefined) { try { fs.fchmodSync(fd, opts.chmod) } catch { /* not ours to change */ } }
  } finally {
    fs.closeSync(fd)
  }
}

/** A read stream over a guarded fd (for line-by-line scanners). */
export function createTranscriptReadStream(filePath: string, encoding: BufferEncoding = 'utf-8', opts?: TranscriptGuardOpts): fs.ReadStream {
  const fd = openTranscriptSync(filePath, 'r', opts)
  return fs.createReadStream('', { fd, encoding, autoClose: true })
}

// ── Reviewer screenshots ─────────────────────────────────────────────────────

/** Where a jailed reviewer is told to save screenshots (inside its own HOME). */
export const JAIL_REVIEW_SHOTS_DIR = '/home/jailuser/cc-review-shots'
/** Where a tmux-mode (non-jailed) reviewer saves them. */
export const HOST_REVIEW_SHOTS_DIR = '/tmp/cc-review-shots'
/** Copy of a jailed reviewer's shots kept after its HOME is removed. */
export function preservedShotsDir(sessionId: string, root: string = JAIL_HOME_ROOT): string {
  return path.join(root, `${sessionId}.review-shots`)
}

export const MAX_REVIEW_SHOT_BYTES = 10 * 1024 * 1024
const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(png|jpe?g)$/i

export interface ReviewShotOpts {
  objectiveId: number
  /** The reviewer's session id (decides which jail HOME a jail path maps into). */
  reviewerSessionId?: string | null
  jailHomeRoot?: string
  hostShotsDir?: string
}

export type ShotType = 'image/png' | 'image/jpeg'

/** PNG / JPEG by magic bytes; null for anything else. */
export function sniffImageType(bytes: Uint8Array): ShotType | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return null
}

/**
 * The host path(s) a reviewer-reported screenshot path may be read from, or a
 * refusal. Only one file directly inside `cc-review-shots/<objectiveId>/`:
 * `/tmp/cc-review-shots/<id>/<f>` for a tmux reviewer, or
 * `~/cc-review-shots/<id>/<f>` (= `/home/jailuser/…`) for a jailed one, mapped
 * through THAT reviewer's own HOME (or the copy kept after it ended).
 */
export function reviewShotCandidates(reported: string, opts: ReviewShotOpts): { paths: string[] } | { refused: string } {
  const raw = String(reported || '').trim()
  const expanded = raw.startsWith('~/') ? path.posix.join('/home/jailuser', raw.slice(2)) : raw
  if (!expanded.startsWith('/')) return { refused: 'not an absolute path' }
  const norm = path.posix.normalize(expanded)
  const name = path.posix.basename(norm)
  if (!SHOT_NAME.test(name)) return { refused: 'not a .png/.jpg file name' }
  const id = String(opts.objectiveId)
  const dir = path.posix.dirname(norm)
  const hostDir = opts.hostShotsDir ?? HOST_REVIEW_SHOTS_DIR
  if (dir === path.posix.join(hostDir, id)) {
    // Literal trusted parent: `/tmp` resolved, then the names WE chose.
    const parent = realOrResolved(path.dirname(hostDir))
    return { paths: [path.join(parent, path.basename(hostDir), id, name)] }
  }
  if (dir === path.posix.join(JAIL_REVIEW_SHOTS_DIR, id)) {
    const sid = opts.reviewerSessionId || ''
    if (!isSafeSessionId(sid)) return { refused: 'jail path but no reviewer session to map it through' }
    const root = realOrResolved(opts.jailHomeRoot ?? JAIL_HOME_ROOT)
    return {
      paths: [
        path.join(root, sid, 'cc-review-shots', id, name),
        path.join(preservedShotsDir(sid, root), id, name),
      ],
    }
  }
  return { refused: `outside cc-review-shots/${id}/` }
}

/**
 * Read one reviewer screenshot, or throw JailPathError. Confined to the
 * reviewer's own `cc-review-shots/<id>/`, regular file, ≤ 10 MB, PNG/JPEG by
 * magic bytes (not by extension).
 */
export function readReviewShotSync(reported: string, opts: ReviewShotOpts): { bytes: Buffer<ArrayBuffer>; contentType: ShotType; hostPath: string } {
  const c = reviewShotCandidates(reported, opts)
  if ('refused' in c) throw new JailPathError(reported, c.refused)
  let refusal: JailPathError | null = null
  let lastErr: unknown = null
  for (const hostPath of c.paths) {
    let fd: number
    try {
      fd = openConfinedSync(hostPath, 'r', [hostPath])
    } catch (err) {
      // A refusal on one candidate outranks "missing" on another.
      if (err instanceof JailPathError) refusal ??= err
      else lastErr = err
      continue
    }
    try {
      const size = fs.fstatSync(fd).size
      if (size > MAX_REVIEW_SHOT_BYTES) throw new JailPathError(reported, `larger than ${MAX_REVIEW_SHOT_BYTES} bytes`)
      const { buf } = readAllFromFd(fd)
      const contentType = sniffImageType(buf)
      if (!contentType) throw new JailPathError(reported, 'not a PNG or JPEG image')
      return { bytes: buf, contentType, hostPath }
    } finally {
      fs.closeSync(fd)
    }
  }
  if (refusal) throw refusal
  throw new JailPathError(reported, `not readable (${(lastErr as Error | null)?.message ?? 'missing'})`)
}

/**
 * Before a jailed reviewer's HOME is removed, keep a copy of the screenshots it
 * saved under `~/cc-review-shots/<id>/` so the review poll can still upload
 * them. Every file passes the same checks as an upload. Never throws.
 */
export function preserveReviewShots(sessionId: string, root: string = JAIL_HOME_ROOT): number {
  if (!isSafeSessionId(sessionId)) return 0
  const realRoot = realOrResolved(root)
  const shots = path.join(realRoot, sessionId, 'cc-review-shots')
  let kept = 0
  let ids: string[]
  try {
    const st = fs.lstatSync(shots)
    if (!st.isDirectory()) return 0
    ids = fs.readdirSync(shots)
  } catch {
    return 0
  }
  for (const id of ids) {
    if (!/^\d{1,12}$/.test(id)) continue
    let names: string[]
    try {
      if (!fs.lstatSync(path.join(shots, id)).isDirectory()) continue
      names = fs.readdirSync(path.join(shots, id)).slice(0, 50)
    } catch { continue }
    for (const name of names) {
      try {
        const shot = readReviewShotSync(path.posix.join(JAIL_REVIEW_SHOTS_DIR, id, name), {
          objectiveId: Number(id), reviewerSessionId: sessionId, jailHomeRoot: realRoot,
        })
        const outDir = path.join(preservedShotsDir(sessionId, realRoot), id)
        fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
        const out = path.join(outDir, name)
        fs.writeFileSync(out, shot.bytes, { flag: 'wx', mode: 0o600 })
        kept++
      } catch { /* refused or unreadable: not kept */ }
    }
  }
  return kept
}
