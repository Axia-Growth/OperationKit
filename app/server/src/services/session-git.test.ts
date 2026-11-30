/**
 * obj 901945 (Neon audit N2) — control-plane git inside a card worktree must
 * never follow the worktree's own (session-controlled) `.git` pointer, never
 * run repo-configured programs, and never run as root.
 *
 * Real throwaway repos in a temp dir. Every "denied" case only checks that the
 * call is REFUSED before git runs; nothing here plants anything executable.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// spend-guard / worktree-reaper pull in the tmux/pty stack; nothing here spawns a terminal.
vi.mock('node-pty', () => ({ default: {}, spawn: () => { throw new Error('no pty in tests') } }))
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SESSION_GIT_FALLBACK_UID,
  SessionGitRefused,
  planSessionGit,
  runSessionGit,
  runSessionGitSync,
  sessionGitEnv,
  sessionGitRunAs,
  sessionGitTarget,
} from './session-git.js'
import { checkpointWorktree, sessionCheckpointGit } from './spend-guard.js'
import { reapObjectiveWorktrees } from './worktree-reaper.js'
import { assertJailUser, buildJailRunArgv } from './session-jail.js'

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] })
}

let tmp: string
let projects: string
let repo: string
let wt: string

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-git-')))
  projects = path.join(tmp, 'projects')
  repo = path.join(projects, 'demo')
  fs.mkdirSync(projects)
  const remote = path.join(tmp, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', remote])
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'init')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', 'origin', 'main')
  wt = path.join(tmp, 'cc-worktree-42')
  git(repo, 'worktree', 'add', '-q', '-b', 'cc/obj-42', wt, 'origin/main')
})
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

const target = () => ({ worktreePath: wt, commonDir: path.join(repo, '.git') })

/** Point the worktree's `.git` somewhere else, as a session could. */
function repoint(to: string): void {
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${to}\n`)
}

describe('planSessionGit pins git to the trusted repo', () => {
  it('runs git for a valid worktree with the dirs pinned and repo programs off', () => {
    const plan = planSessionGit(target(), ['status', '--porcelain'], { getuid: () => 1000 })
    const admin = path.join(repo, '.git', 'worktrees', 'cc-worktree-42')
    expect(plan.args[0]).toBe(`--git-dir=${admin}`)
    expect(plan.args[1]).toBe(`--work-tree=${wt}`)
    expect(plan.args).toEqual(expect.arrayContaining(['core.hooksPath=/dev/null', 'core.fsmonitor=false']))
    expect(plan.env.GIT_COMMON_DIR).toBe(path.join(repo, '.git'))
    expect(plan.env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(plan.env.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(plan.uid).toBeUndefined() // not root → nothing to drop
    expect(runSessionGitSync(target(), ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('cc/obj-42')
  })

  it('denies a pointer rewritten to a git dir outside the repo', () => {
    const foreign = path.join(tmp, 'foreign')
    execFileSync('git', ['init', '-q', foreign])
    repoint(path.join(foreign, '.git'))
    expect(() => planSessionGit(target(), ['status'])).toThrow(SessionGitRefused)
    expect(() => runSessionGitSync(target(), ['status'])).toThrow(/untrusted git pointer/)
  })

  it('denies a pointer into the worktree itself', () => {
    repoint(path.join(wt, 'sub', '.git'))
    expect(() => planSessionGit(target(), ['status'])).toThrow(SessionGitRefused)
  })

  it('denies a `.git` directory put in place of the pointer', () => {
    fs.rmSync(path.join(wt, '.git'))
    execFileSync('git', ['init', '-q', wt])
    expect(() => planSessionGit(target(), ['status'])).toThrow(/not-a-pointer/)
  })

  it('denies a pointer to ANOTHER card\'s admin dir', () => {
    const other = path.join(tmp, 'cc-worktree-43')
    git(repo, 'worktree', 'add', '-q', '-b', 'cc/obj-43', other, 'origin/main')
    repoint(path.join(repo, '.git', 'worktrees', 'cc-worktree-43'))
    expect(() => planSessionGit(target(), ['status'])).toThrow(/backlink-mismatch/)
  })

  it('denies an admin dir that is a symlink out of `<commonDir>/worktrees`', () => {
    const admin = path.join(repo, '.git', 'worktrees', 'cc-worktree-42')
    const moved = path.join(tmp, 'moved-admin')
    fs.renameSync(admin, moved)
    fs.symlinkSync(moved, admin)
    expect(() => planSessionGit(target(), ['status'])).toThrow(/resolves outside/)
  })

  it('denies a "common dir" that lives inside the worktree', () => {
    expect(() => planSessionGit({ worktreePath: wt, commonDir: path.join(wt, '.git') }, ['status'])).toThrow(SessionGitRefused)
    expect(sessionGitTarget(wt, wt)).toBeNull()
  })

  it('async runner refuses the same way', async () => {
    repoint('/nonexistent/.git/worktrees/x')
    await expect(runSessionGit(target(), ['status'])).rejects.toBeInstanceOf(SessionGitRefused)
  })

  it('strips inherited GIT_* that would redirect git', () => {
    const env = sessionGitEnv({ PATH: '/bin', GIT_DIR: '/x', GIT_WORK_TREE: '/y', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'x', GIT_INDEX_FILE: '/z', GIT_EXEC_PATH: '/e', GIT_SSH_COMMAND: 's' }, '/r/.git')
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_INDEX_FILE', 'GIT_EXEC_PATH', 'GIT_SSH_COMMAND']) {
      expect(env[k]).toBeUndefined()
    }
    expect(env.PATH).toBe('/bin')
    expect(env.GIT_COMMON_DIR).toBe('/r/.git')
  })
})

describe('session git never runs as root', () => {
  it('drops to the worktree owner when the control plane is root', () => {
    expect(sessionGitRunAs(wt, { getuid: () => 0, stat: () => ({ uid: 1000, gid: 1000 }) })).toEqual({ uid: 1000, gid: 1000 })
    const plan = planSessionGit(target(), ['status'], { getuid: () => 0, stat: () => ({ uid: 1000, gid: 1000 }) })
    expect(plan.uid).toBe(1000)
    expect(plan.gid).toBe(1000)
  })

  it('a root-owned (or unreadable) worktree runs as nobody, never root', () => {
    expect(sessionGitRunAs(wt, { getuid: () => 0, stat: () => ({ uid: 0, gid: 0 }) })).toEqual({ uid: SESSION_GIT_FALLBACK_UID, gid: SESSION_GIT_FALLBACK_UID })
    expect(sessionGitRunAs(wt, { getuid: () => 0, stat: () => { throw new Error('ENOENT') } })?.uid).toBe(SESSION_GIT_FALLBACK_UID)
    expect(sessionGitRunAs(wt, { getuid: () => 0, stat: () => ({ uid: 1000, gid: 0 }) })).toEqual({ uid: 1000, gid: SESSION_GIT_FALLBACK_UID })
  })

  it('a non-root control plane has nothing to drop', () => {
    expect(sessionGitRunAs(wt, { getuid: () => 1000 })).toBeNull()
  })

  it('the jail itself refuses root and name-based users', () => {
    for (const bad of ['root', 'root:root', '0', '0:0', '1000:0', ' 0', '00', 'jailuser', '1000:root', '-1']) {
      expect(() => assertJailUser(bad)).toThrow(/non-root/)
    }
    expect(() => assertJailUser('1000:1000')).not.toThrow()
    expect(() => assertJailUser('1001')).not.toThrow()
    const base = { objectiveId: 7, sessionId: 's-7', worktreePath: '/tmp/cc-worktree-7', homePath: '/tmp/cc-jail-homes/s-7' }
    expect(() => buildJailRunArgv({ ...base, user: 'root:root' })).toThrow(/non-root/)
  })
})

describe('spend-guard checkpoint uses the hardened runner', () => {
  const obj = { id: 42, status: 'review', project: 'demo', workspace: 'w' }

  it('commits leftover work in a valid worktree', () => {
    fs.writeFileSync(path.join(wt, 'wip.txt'), 'wip\n')
    const r = checkpointWorktree(wt, 'obj 42', sessionCheckpointGit(obj, () => repo))
    expect(r.state).toBe('committed')
    expect(git(wt, 'log', '-1', '--format=%s')).toMatch(/^WIP: spend guard checkpoint/)
  })

  it('refuses (state=failed, nothing committed) when the pointer was rewritten', () => {
    const before = git(repo, 'rev-parse', 'cc/obj-42').trim()
    fs.writeFileSync(path.join(wt, 'wip.txt'), 'wip\n')
    repoint(path.join(tmp, 'elsewhere', '.git'))
    const r = checkpointWorktree(wt, 'obj 42', sessionCheckpointGit(obj, () => repo))
    expect(r.state).toBe('failed')
    expect(r.error).toMatch(/untrusted git pointer/)
    expect(git(repo, 'rev-parse', 'cc/obj-42').trim()).toBe(before)
  })

  it('refuses when there is no trusted project checkout to anchor on', () => {
    const r = checkpointWorktree(wt, 'obj 42', sessionCheckpointGit(obj, () => { throw new Error('no project') }))
    expect(r.state).toBe('failed')
  })
})

describe('worktree reaper takes the repo from the trusted side', () => {
  it('reaps a clean, pushed worktree of a done card', async () => {
    const legacy = path.join(projects, '.cc-worktree-44')
    git(repo, 'worktree', 'add', '-q', '-b', 'cc/obj-44', legacy, 'origin/main')
    const results = await reapObjectiveWorktrees(44, {}, { projectsDir: projects, readStatus: () => 'done', processCwds: () => [], dryRun: true, log: () => {} })
    expect(results.map(r => r.outcome)).toEqual(['would-remove'])
  })

  it('keeps (never removes) a worktree whose pointer was rewritten', async () => {
    const legacy = path.join(projects, '.cc-worktree-45')
    git(repo, 'worktree', 'add', '-q', '-b', 'cc/obj-45', legacy, 'origin/main')
    fs.writeFileSync(path.join(legacy, '.git'), `gitdir: ${path.join(tmp, 'elsewhere', '.git')}\n`)
    const results = await reapObjectiveWorktrees(45, {}, { projectsDir: projects, readStatus: () => 'done', processCwds: () => [], dryRun: false, log: () => {} })
    expect(results).toEqual([expect.objectContaining({ outcome: 'kept', reason: 'probe-failed' })])
    expect(fs.existsSync(legacy)).toBe(true)
  })

  it('ignores a worktree no trusted checkout has registered', async () => {
    const stray = path.join(projects, '.cc-worktree-46')
    fs.mkdirSync(stray)
    const foreign = path.join(tmp, 'foreign')
    execFileSync('git', ['init', '-q', foreign])
    fs.writeFileSync(path.join(stray, '.git'), `gitdir: ${path.join(foreign, '.git')}\n`)
    const logs: string[] = []
    const results = await reapObjectiveWorktrees(46, {}, { projectsDir: projects, readStatus: () => 'done', processCwds: () => [], dryRun: false, log: m => logs.push(m) })
    expect(results).toEqual([])
    expect(logs.some(l => l.includes('not a git worktree'))).toBe(true)
    expect(fs.existsSync(stray)).toBe(true)
  })
})
