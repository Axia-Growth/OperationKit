/**
 * Real git evidence that a session's worktree changed — never guessed from
 * shell command text (obj 902410).
 *
 * `session-intel-parse.ts` only counts files touched via the Write/Edit tool
 * calls, so a session that wrote a file with the Bash tool (`cat >`, `tee`, a
 * script) or made a bare `git commit` reads as "0 files changed" to the
 * no-op-spawn guard in `poller-decisions.ts`, even though it plainly left
 * something behind. Both shapes show up directly in the worktree's own git
 * state — dirty working tree, or commits ahead of `origin/main` — so this
 * module checks that instead of parsing the transcript or the shell text.
 *
 * Deliberately dependency-light (fs + the hardened session-git runner): no DB,
 * no tmux, no session-manager imports, so it stays cheap to call on every
 * session end and trivial to unit test against a throwaway git repo.
 */
import fs from 'fs'
import { runSessionGitSync } from '../services/session-git.js'

/** The per-session worktree path for an objective (the literal `computeIsolation` uses). */
export function worktreePathForObjective(objective: { id?: number | null }): string {
  return `/tmp/cc-worktree-${objective.id}`
}

/**
 * True when `worktreePath` has either uncommitted changes or local commits
 * ahead of `origin/main`. Never throws — any git/filesystem failure (no
 * worktree, no git repo, no origin) is treated as "no evidence of change",
 * same as the pre-fix behavior for a card with no worktree at all.
 *
 * obj 902465: the worktree is written by the session, so git runs through
 * `runSessionGitSync` — pointer validated against the TRUSTED `projectDir`,
 * hooks and `core.fsmonitor` off, never as root. No trusted project (or a
 * pointer that does not validate) = no evidence of change.
 */
export function worktreeHasRealChanges(worktreePath: string, projectDir: string | null | undefined): boolean {
  if (!fs.existsSync(worktreePath)) return false
  const git = (args: string[]) => runSessionGitSync(worktreePath, projectDir, args, { timeoutMs: 5000 })
  try {
    if (git(['status', '--porcelain']).trim().length > 0) return true
  } catch {
    return false
  }
  let base = 'HEAD'
  try {
    git(['rev-parse', '--verify', '--quiet', 'origin/main'])
    base = 'origin/main'
  } catch {
    // No origin/main reachable from this worktree — fall back to HEAD, which
    // makes the ahead-count below always 0 (the status check above already
    // covers the uncommitted case, so this just means "nothing more to find").
  }
  try {
    return parseInt(git(['rev-list', '--count', `${base}..HEAD`]).trim(), 10) > 0
  } catch {
    return false
  }
}

/**
 * True when the worktree's branch has COMMITS ahead of `origin/main` (obj 904927).
 * Uncommitted edits do not count: a run continued "from its branch" only has what
 * was committed. Never throws; any failure reads as "no commits".
 */
export function worktreeHasCommitsAhead(worktreePath: string, projectDir: string | null | undefined): boolean {
  if (!fs.existsSync(worktreePath)) return false
  const git = (args: string[]) => runSessionGitSync(worktreePath, projectDir, args, { timeoutMs: 5000 })
  try {
    git(['rev-parse', '--verify', '--quiet', 'origin/main'])
    return parseInt(git(['rev-list', '--count', 'origin/main..HEAD']).trim(), 10) > 0
  } catch {
    return false
  }
}
