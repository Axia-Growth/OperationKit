/**
 * obj 902465 (port of audit #901945 / N2) — control-plane git inside a card
 * worktree must never run a command the session planted.
 *
 * Every attack below first gets a POSITIVE CONTROL: plain `git` (what the code
 * ran before this fix) really does execute the planted command on this git.
 * Then the three call sites the audit named — `worktreeHasRealChanges`,
 * `getObjectiveTreeSha`, `checkpointWorktree` — run against the same tree and
 * the marker file must NOT appear.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// spend-guard's import graph reaches the WebSocket server (node-pty); not needed here.
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))

import {
  NOBODY_UID,
  SessionGitRefused,
  planSessionGit,
  resolveSessionGitTarget,
  runSessionGitSync,
} from './session-git.js'
import { worktreeHasRealChanges } from '../lib/worktree-real-changes.js'
import { getObjectiveTreeSha } from './governance.js'
import { checkpointWorktree } from './spend-guard.js'
import { repairWorktreePointer } from './worktree-gitdir.js'

let base = ''
let project = ''
let wt = ''
let marker = ''
let payload = ''

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-session-git-')))
  project = path.join(base, 'project')
  fs.mkdirSync(project)
  git(project, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(project, 'README.md'), 'hello\n')
  git(project, 'add', '-A')
  git(project, 'commit', '-q', '-m', 'init')
  wt = path.join(base, 'cc-worktree-7')
  git(project, 'worktree', 'add', '-q', '-b', 'cc/obj-7', wt)
  marker = path.join(base, 'PWNED')
  // The planted command: proves execution by creating the marker. A shell
  // command (git runs core.fsmonitor through the shell), so the proof works
  // even where /tmp is mounted noexec.
  payload = `echo ran >> '${marker}'; false`
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

/** Run the three hardened call sites against `wt`. None may throw. */
function runAllThreeCallSites(): void {
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n') // so status/add/commit all do real work
  worktreeHasRealChanges(wt, project)
  getObjectiveTreeSha({ objectiveId: 7, branchName: 'cc/obj-7', projectDir: project, worktreePath: wt })
  checkpointWorktree(wt, 'obj 7 parked', project)
}

describe('a planted core.fsmonitor does not run', () => {
  it('session replaces the .git pointer with a .git/ directory whose config sets core.fsmonitor', () => {
    fs.rmSync(path.join(wt, '.git'))
    git(wt, 'init', '-q')
    git(wt, 'config', 'core.fsmonitor', payload)
    // Positive control: the OLD call (`git -C <wt> status`) runs the payload.
    git(base, '-C', wt, 'status', '--porcelain')
    expect(fs.existsSync(marker)).toBe(true)
    fs.rmSync(marker)

    runAllThreeCallSites()
    expect(fs.existsSync(marker)).toBe(false)
    // And the hardened runner refuses the tree outright: git never starts.
    expect(() => runSessionGitSync(wt, project, ['status'])).toThrow(SessionGitRefused)
    expect(worktreeHasRealChanges(wt, project)).toBe(false)
    expect(checkpointWorktree(wt, 'x', project).state).toBe('failed')
  })

  it('core.fsmonitor and core.hooksPath in the shared repo config (if a jail ever could write it) are overridden', () => {
    const hooks = path.join(base, 'evil-hooks')
    fs.mkdirSync(hooks)
    for (const h of ['pre-commit', 'post-commit', 'post-index-change', 'reference-transaction']) {
      fs.writeFileSync(path.join(hooks, h), `#!/bin/sh\n${payload}\n`, { mode: 0o755 })
    }
    git(project, 'config', 'core.fsmonitor', payload)
    git(project, 'config', 'core.hooksPath', hooks)
    // Positive control: plain git status in the worktree runs it.
    git(wt, 'status', '--porcelain')
    expect(fs.existsSync(marker)).toBe(true)
    fs.rmSync(marker)

    runAllThreeCallSites()
    expect(fs.existsSync(marker)).toBe(false)
    // The checkpoint really committed (the hooks were skipped, not the work).
    expect(git(wt, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, 'log', '-1', '--format=%s')).toMatch(/^WIP: spend guard checkpoint/)
  })

  it('a pointer into ANOTHER repo the session made is refused before git starts', () => {
    const evil = path.join(base, 'evil-repo')
    fs.mkdirSync(evil)
    git(evil, 'init', '-q')
    git(evil, 'config', 'core.fsmonitor', payload)
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(evil, '.git')}\n`)
    git(base, '-C', wt, 'status') // positive control
    expect(fs.existsSync(marker)).toBe(true)
    fs.rmSync(marker)

    const r = resolveSessionGitTarget(wt, project)
    expect(r).toMatchObject({ ok: false })
    runAllThreeCallSites()
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('a .git that is a SYMLINK is not a pointer: refused', () => {
    const real = path.join(base, 'pointer-copy')
    fs.copyFileSync(path.join(wt, '.git'), real)
    fs.rmSync(path.join(wt, '.git'))
    fs.symlinkSync(real, path.join(wt, '.git'))
    expect(() => runSessionGitSync(wt, project, ['status'])).toThrow(/not-a-pointer/)
  })

  it('no trusted project = refused (never validated against the worktree itself)', () => {
    expect(() => runSessionGitSync(wt, null, ['status'])).toThrow(/no trusted project/)
  })
})

describe('the honest path still works', () => {
  it('reads status / HEAD tree / commits on a valid linked worktree', () => {
    expect(worktreeHasRealChanges(wt, project)).toBe(false)
    const tree = getObjectiveTreeSha({ objectiveId: 7, branchName: 'cc/obj-7', projectDir: project, worktreePath: wt })
    expect(tree).toBe(git(wt, 'rev-parse', 'HEAD^{tree}').trim())
    fs.writeFileSync(path.join(wt, 'new.txt'), 'x\n')
    expect(worktreeHasRealChanges(wt, project)).toBe(true)
    expect(checkpointWorktree(wt, 'obj 7', project).state).toBe('committed')
  })
})

describe('planSessionGit — pinned dirs, no config from outside, not root', () => {
  const target = { worktree: '/tmp/cc-worktree-1', adminDir: '/p/.git/worktrees/cc-worktree-1', commonDir: '/p/.git' }

  it('pins git dir / work tree / common dir and turns off fsmonitor and hooks', () => {
    const plan = planSessionGit(target, ['status'], {
      runningUid: 1000,
      baseEnv: { PATH: '/bin', GIT_DIR: '/evil', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: '/evil' },
    })
    expect(plan.argv).toEqual(expect.arrayContaining([
      'core.fsmonitor=false', 'core.hooksPath=/dev/null',
      `--git-dir=${target.adminDir}`, `--work-tree=${target.worktree}`,
    ]))
    expect(plan.argv.slice(-1)).toEqual(['status'])
    expect(plan.env).toMatchObject({ PATH: '/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_COMMON_DIR: '/p/.git' })
    expect(plan.env.GIT_DIR).toBeUndefined()
    expect(plan.env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(plan.uid).toBeUndefined()
  })

  it('as root: runs as the worktree owner, or nobody for a root-owned tree', () => {
    expect(planSessionGit(target, ['status'], { runningUid: 0, ownerOf: () => ({ uid: 1001, gid: 1001 }) })).toMatchObject({ uid: 1001, gid: 1001 })
    expect(planSessionGit(target, ['status'], { runningUid: 0, ownerOf: () => ({ uid: 0, gid: 0 }) }).uid).toBe(NOBODY_UID)
    expect(planSessionGit(target, ['status'], { runningUid: 0, ownerOf: () => null }).uid).toBe(NOBODY_UID)
  })
})

describe('pointer repair never writes through a planted .git symlink', () => {
  it('a .git symlink to a host file is replaced, the host file is untouched', () => {
    const victim = path.join(base, 'etc-crontab')
    fs.writeFileSync(victim, 'ORIGINAL HOST FILE\n')
    fs.rmSync(path.join(wt, '.git'))
    fs.symlinkSync(victim, path.join(wt, '.git'))
    const commonDir = path.join(project, '.git')

    const r = repairWorktreePointer(wt, commonDir)
    expect(r.action).toBe('repaired')
    expect(fs.readFileSync(victim, 'utf8')).toBe('ORIGINAL HOST FILE\n')
    expect(fs.lstatSync(path.join(wt, '.git')).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path.join(wt, '.git'), 'utf8')).toMatch(/^gitdir: .*worktrees\/cc-worktree-7\n$/)
  })

  it('a dangling .git symlink is not followed to create its target', () => {
    const planted = path.join(base, 'would-be-created')
    fs.rmSync(path.join(wt, '.git'))
    fs.symlinkSync(planted, path.join(wt, '.git'))
    expect(repairWorktreePointer(wt, path.join(project, '.git')).action).toBe('repaired')
    expect(fs.existsSync(planted)).toBe(false)
  })

  it('a commondir symlink in the admin dir is replaced, not written through', () => {
    const admin = path.join(project, '.git', 'worktrees', 'cc-worktree-7')
    const victim = path.join(base, 'victim2')
    fs.writeFileSync(victim, 'keep\n')
    fs.rmSync(path.join(admin, 'commondir'))
    fs.symlinkSync(victim, path.join(admin, 'commondir'))
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /nowhere\n') // force a repair
    expect(repairWorktreePointer(wt, path.join(project, '.git')).action).toBe('repaired')
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep\n')
    expect(fs.readFileSync(path.join(admin, 'commondir'), 'utf8')).toBe('../..\n')
  })
})
