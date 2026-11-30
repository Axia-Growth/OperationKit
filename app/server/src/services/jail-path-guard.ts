/**
 * jail-path-guard — the control plane must never read a HOST file on a jailed
 * session's behalf. (obj 901945, Neon audit N1)
 *
 * ## The gap
 *
 * A jailed session (SESSION_ISOLATION=docker) sees exactly its mapped binds:
 * its worktree at `/workspace` and its own HOME at `/home/jailuser`
 * (session-jail.ts). It cannot open anything else itself. But the control plane
 * runs as root OUTSIDE the jail and reads files the jail controls:
 *
 *   1. Transcripts. The canonical `<TRANSCRIPT_DIR>/<sid>.jsonl` / `.log` are
 *      symlinks INTO the jail HOME (`<JAIL_HOME_ROOT>/<sid>/.cc/<sid>.jsonl`,
 *      session-tmux.ts `linkTranscript`). The jail owns that directory, so it
 *      can replace its transcript with a symlink (or a FIFO, or a device node
 *      path) of its choosing. Every root reader that follows the canonical link
 *      then follows the jail's link too, onto whatever host path it names — and
 *      some of those readers hand the bytes back (progress API, transcript
 *      viewer, `materializeTranscript`'s permanent copy).
 *   2. Paths a session REPORTS. A reviewer's `<screenshots>` list is a list of
 *      absolute paths written by the session; the poller used to read each one
 *      as a host path and upload it.
 *
 * ## The rule
 *
 * Whatever the control plane opens for a jailed session must land INSIDE that
 * session's own mapped binds, after every symlink is resolved, and must be a
 * regular file. The check is done on the file descriptor actually opened
 * (`/proc/self/fd/<n>`), so a swap between "check" and "open" cannot slip a
 * different file in. Opening uses O_NONBLOCK so a FIFO planted in place of a
 * transcript cannot hang the poller, and a non-regular file is refused.
 *
 * Non-jailed transcripts (tmux mode: the canonical path is a plain file the
 * control plane wrote) are unaffected.
 */
import fs from 'node:fs'
import path from 'node:path'
import { JAIL_HOME_ROOT } from './jail-home.js'

/** Thrown when a read would leave the session's jail map. */
export class JailPathEscapeError extends Error {
  readonly code = 'JAIL_PATH_ESCAPE'
  constructor(message: string) {
    super(message)
    this.name = 'JailPathEscapeError'
  }
}

function strip(p: string): string {
  return p.replace(/\/+$/, '') || '/'
}

/** Lexical containment: `p` is `root` or below it. Both must already be absolute. */
export function isPathWithin(p: string, root: string): boolean {
  const a = strip(path.resolve(p))
  const b = strip(path.resolve(root))
  return a === b || a.startsWith(b === '/' ? '/' : b + '/')
}

function realOrNull(p: string): string | null {
  try { return fs.realpathSync(p) } catch { return null }
}

/**
 * The path of the file a descriptor actually refers to. Linux: the kernel's
 * own answer via /proc. Elsewhere (macOS dev boxes) fall back to `realpath` of
 * the path that was opened — weaker, but no install runs jails off Linux.
 */
function fdPath(fd: number, openedPath: string): string | null {
  try { return fs.readlinkSync(`/proc/self/fd/${fd}`) } catch { /* not Linux */ }
  return realOrNull(openedPath)
}

/**
 * Which jail HOME (if any) a transcript path belongs to. Either the path is
 * itself under the jail-home root (`resolveSessionTranscript`'s fallback), or
 * it is a symlink the CONTROL PLANE made whose target is (the canonical
 * `<TRANSCRIPT_DIR>/<sid>.jsonl` link). The returned dir is the session's HOME
 * bind on the host — the only place its reads may land.
 */
export function jailHomeAnchor(p: string, root: string = JAIL_HOME_ROOT): string | null {
  const r = strip(path.resolve(root))
  const firstSegmentHome = (q: string): string | null => {
    const abs = path.resolve(q)
    if (!isPathWithin(abs, r) || strip(abs) === r) return null
    const seg = path.relative(r, abs).split(path.sep)[0]
    return seg && seg !== '..' ? path.join(r, seg) : null
  }
  const direct = firstSegmentHome(p)
  if (direct) return direct
  try {
    const st = fs.lstatSync(p)
    if (!st.isSymbolicLink()) return null
    const target = fs.readlinkSync(p)
    return firstSegmentHome(path.resolve(path.dirname(p), target))
  } catch {
    return null
  }
}

/**
 * Open `p` read-only for a transcript reader. When `p` belongs to a jailed
 * session (see {@link jailHomeAnchor}) the opened file must be a regular file
 * inside that session's own HOME, or this throws {@link JailPathEscapeError}.
 * The caller owns the returned fd.
 */
export function openTranscriptSync(p: string, root: string = JAIL_HOME_ROOT): number {
  const anchor = jailHomeAnchor(p, root)
  // O_NONBLOCK: opening a FIFO for read must not block the caller.
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const st = fs.fstatSync(fd)
    if (anchor) {
      if (!st.isFile()) throw new JailPathEscapeError(`refusing ${p}: jailed transcript is not a regular file`)
      const landed = fdPath(fd, p)
      const home = realOrNull(anchor)
      if (!landed || !home || !isPathWithin(landed, home)) {
        throw new JailPathEscapeError(`refusing ${p}: resolves outside its jail HOME (${anchor})`)
      }
    }
    return fd
  } catch (err) {
    fs.closeSync(fd)
    throw err
  }
}

/** `fs.readFileSync` for transcripts, through {@link openTranscriptSync}. */
export function readTranscriptSync(p: string, encoding: BufferEncoding, root?: string): string
export function readTranscriptSync(p: string, encoding?: null, root?: string): Buffer
export function readTranscriptSync(p: string, encoding?: BufferEncoding | null, root: string = JAIL_HOME_ROOT): string | Buffer {
  const fd = openTranscriptSync(p, root)
  try {
    return encoding ? fs.readFileSync(fd, encoding) : fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** `fs.createReadStream` for transcripts, through {@link openTranscriptSync}. */
export function createTranscriptReadStream(p: string, opts: { encoding?: BufferEncoding } = {}, root: string = JAIL_HOME_ROOT): fs.ReadStream {
  const fd = openTranscriptSync(p, root)
  return fs.createReadStream('', { ...opts, fd, autoClose: true })
}

// ── Session-reported paths ────────────────────────────────────────────────────

/** One jail bind: container-side path → host-side (control-plane) path. */
export interface JailBind {
  guest: string
  host: string
}

/**
 * Translate a path a jailed session REPORTED (container view) to the host path
 * it really names, using ONLY that session's binds. Anything outside every bind
 * (e.g. `/etc/passwd`, `/home/operator/...`, the jail's own `/tmp` tmpfs, which
 * the host cannot see anyway) is null. `..` is collapsed before matching, so it
 * cannot climb out of a bind.
 */
export function jailPathToHost(guestPath: string, binds: JailBind[]): string | null {
  if (typeof guestPath !== 'string' || !guestPath.startsWith('/') || guestPath.includes('\0')) return null
  const norm = path.posix.normalize(guestPath)
  const sorted = [...binds].sort((a, b) => b.guest.length - a.guest.length)
  for (const { guest, host } of sorted) {
    const g = strip(guest)
    if (norm === g) return strip(host)
    if (norm.startsWith(g + '/')) return path.join(strip(host), norm.slice(g.length + 1))
  }
  return null
}

/**
 * Read a file that must live inside `root` (after symlinks), refusing anything
 * else. Returns null instead of throwing: callers are best-effort uploaders.
 * TOCTOU-safe the same way as {@link openTranscriptSync}.
 */
export function readFileContained(p: string, root: string, opts: { maxBytes?: number } = {}): Buffer<ArrayBuffer> | null {
  const realRoot = realOrNull(root)
  if (!realRoot) return null
  let fd: number | null = null
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return null
    if (opts.maxBytes != null && st.size > opts.maxBytes) return null
    const landed = fdPath(fd, p)
    if (!landed || !isPathWithin(landed, realRoot)) return null
    return fs.readFileSync(fd)
  } catch {
    return null
  } finally {
    if (fd != null) try { fs.closeSync(fd) } catch { /* already closed */ }
  }
}
