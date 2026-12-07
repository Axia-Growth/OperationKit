// obj 902556 — card #901745 failed to start on every follow-up for hours on
// 2026-12-07 ("The agent did not start (tried 3 times)") with no hint of why.
// The respawn path (sendFollowUp / startSession) fails CLOSED when
// ensureWorktree() cannot create the card's isolated worktree — correct — but
// the thrown error only ever said "ensureWorktree failed for <dir> (branch
// <name>)", never the actual git error ensureWorktree already had in hand (it
// only reached a console.error on the host). One real way ensureWorktree fails
// is exactly what the card's own facts point at: another objective's worktree
// has the SAME branch checked out, so `git worktree add` refuses with "already
// checked out at <path>". This pins that failure mode with a REAL git repo and
// proves the caller's error now carries the actual git stderr via
// ensureWorktreeFailureReason(), not just a generic "failed" message.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// session-worktree pulls in the tmux/pty stack; nothing here spawns a terminal.
vi.mock('node-pty', () => ({ default: {}, spawn: () => { throw new Error('no pty in tests') } }))

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Objective } from '@operationkit/shared'

let PROJECT_DIR = ''

// ensureWorktree resolves the project checkout through resolveWorkdir
// (re-exported from prompt-builder.js). Point it at our throwaway repo instead
// of touching real workspaces.json / the live /home/operator/projects tree.
vi.mock('./prompt-builder.js', () => ({
  resolveWorkdir: () => PROJECT_DIR,
}))

import { ensureWorktree, ensureWorktreeFailureReason } from './session-worktree.js'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
}

const BRANCH = 'cc/obj-901745-add-one-post-install-comma'
// Fake, test-only objective ids far outside any real range — ensureWorktree
// hardcodes `/tmp/cc-worktree-<id>`, so these must not collide with anything
// a real session could be using, and are cleaned up in afterEach.
const CARD_ID = 9_902_556_1
const OTHER_CARD_ID = 9_902_556_2
const worktreePathFor = (id: number) => `/tmp/cc-worktree-${id}`

let root: string

function makeObjective(id: number): Objective {
  return {
    id,
    project: 'test-repo',
    workspace: 'operationkit',
    parent_id: null,
  } as unknown as Objective
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-branch-collision-')))
  PROJECT_DIR = path.join(root, 'project')
  fs.mkdirSync(PROJECT_DIR, { recursive: true })
  git(PROJECT_DIR, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(PROJECT_DIR, 'README.md'), 'hi\n')
  git(PROJECT_DIR, 'add', '.')
  git(PROJECT_DIR, 'commit', '-qm', 'init')
  for (const id of [CARD_ID, OTHER_CARD_ID]) {
    fs.rmSync(worktreePathFor(id), { recursive: true, force: true })
  }
})

afterEach(() => {
  for (const id of [CARD_ID, OTHER_CARD_ID]) {
    try { execFileSync('git', ['-C', PROJECT_DIR, 'worktree', 'remove', '--force', worktreePathFor(id)], { stdio: 'pipe' }) } catch {}
    fs.rmSync(worktreePathFor(id), { recursive: true, force: true })
  }
  fs.rmSync(root, { recursive: true, force: true })
})

describe('ensureWorktree: branch already checked out in ANOTHER worktree (obj 902556)', () => {
  it('fails every time, and now records the real git reason instead of swallowing it', () => {
    // Simulate a second objective (e.g. a sibling card pushing a fix directly to
    // this PR's branch) that already has BRANCH checked out in its own worktree.
    git(PROJECT_DIR, 'worktree', 'add', '-q', '-b', BRANCH, worktreePathFor(OTHER_CARD_ID), 'main')

    // The card under test tries to (re)create ITS worktree on the SAME branch,
    // exactly as a follow-up respawn does via ensureWorktree(objective, branchName).
    const objective = makeObjective(CARD_ID)
    const result = ensureWorktree(objective, BRANCH)

    // Fails closed every time (deterministic — this never self-heals on retry).
    expect(result).toBeNull()
    expect(fs.existsSync(worktreePathFor(CARD_ID))).toBe(false)

    // The fix: the real git error is now retrievable by the caller instead of
    // only reaching a host-side console.error.
    const reason = ensureWorktreeFailureReason(objective.id)
    expect(reason).not.toBeNull()
    expect(reason).toMatch(/already (checked out|used by worktree)/i)
    expect(reason).toContain(BRANCH)

    // Retrying (what the unanswered-followup net does up to 3 times) reproduces
    // the exact same failure and the exact same reason — this is not a transient
    // hiccup that clears on its own, which is why it recurred 6 times in a row.
    expect(ensureWorktree(objective, BRANCH)).toBeNull()
    expect(ensureWorktreeFailureReason(objective.id)).toMatch(/already (checked out|used by worktree)/i)
  })

  it('clears the stale reason once the collision is gone and the worktree can be created', () => {
    git(PROJECT_DIR, 'worktree', 'add', '-q', '-b', BRANCH, worktreePathFor(OTHER_CARD_ID), 'main')
    const objective = makeObjective(CARD_ID)
    expect(ensureWorktree(objective, BRANCH)).toBeNull()
    expect(ensureWorktreeFailureReason(objective.id)).not.toBeNull()

    // Clear the collision (the one step that fixes a card stuck like this).
    execFileSync('git', ['-C', PROJECT_DIR, 'worktree', 'remove', '--force', worktreePathFor(OTHER_CARD_ID)], { stdio: 'pipe' })

    const result = ensureWorktree(objective, BRANCH)
    expect(result).toBe(worktreePathFor(CARD_ID))
    expect(ensureWorktreeFailureReason(objective.id)).toBeNull()
  })
})
