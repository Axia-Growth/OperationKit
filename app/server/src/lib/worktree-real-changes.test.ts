import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { worktreeHasRealChanges, worktreePathForObjective } from './worktree-real-changes.js'

// obj 902410 — the live-run failure (card #901745, PR 961): a worker answered
// in ~10s and saved its file from the SHELL (not the Write/Edit tool), so the
// transcript's Write/Edit-only file count saw 0 files and the card skipped the
// AI reviewer. worktreeHasRealChanges checks the worktree's actual git state —
// never the shell command text — so it must say "yes, something changed" for
// exactly that shape, and "no" for a genuine reads-only run (the 706967/707614
// shape the short-session rule exists for).

const dirs: string[] = []
let project = ''
function tmpRepo(): string {
  // A bare "origin", a clone of it (the trusted project checkout) and a linked
  // worktree cut from it (the card worktree), so `origin/main` exists and a
  // later local commit is genuinely ahead of it — matching a real worktree,
  // which branches off origin/main (see resolveWorktreeBase).
  const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-worktree-real-changes-origin-'))
  dirs.push(originDir)
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', originDir], { stdio: 'pipe' })

  project = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-worktree-real-changes-'))
  dirs.push(project)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('remote', 'add', 'origin', originDir)
  fs.writeFileSync(path.join(project, 'README.md'), 'hello\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  git('push', '-q', 'origin', 'main')
  git('fetch', '-q', 'origin')
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-worktree-real-changes-wt-'))
  dirs.push(wtParent)
  const dir = path.join(wtParent, 'cc-worktree-1')
  git('worktree', 'add', '-q', '-b', 'cc/obj-1', dir, 'origin/main')
  return dir
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('worktreePathForObjective', () => {
  it('matches the literal computeIsolation uses', () => {
    expect(worktreePathForObjective({ id: 777 })).toBe('/tmp/cc-worktree-777')
  })
})

describe('worktreeHasRealChanges', () => {
  it('missing worktree (no session ever isolated) → false', () => {
    expect(worktreeHasRealChanges('/tmp/cc-worktree-does-not-exist-902410', '/tmp')).toBe(false)
  })

  it('reads-only short session, unchanged tree → false (the 706967/707614 shape stays cheap)', () => {
    const dir = tmpRepo()
    expect(worktreeHasRealChanges(dir, project)).toBe(false)
  })

  it('a file saved from the shell (cat >, tee, a script) with no Write/Edit tool call → true', () => {
    const dir = tmpRepo()
    // Simulates `cat > answer.md` from a Bash tool call — never touches the
    // Write/Edit tools session-intel-parse.ts counts, but it is still a real,
    // uncommitted change sitting in the worktree.
    fs.writeFileSync(path.join(dir, 'answer.md'), 'done\n')
    expect(worktreeHasRealChanges(dir, project)).toBe(true)
  })

  it('a short session whose only output is a git commit → true', () => {
    const dir = tmpRepo()
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
    fs.writeFileSync(path.join(dir, 'answer.md'), 'done\n')
    git('add', '.')
    git('commit', '-q', '-m', 'shell commit, no Write/Edit tool call')
    expect(worktreeHasRealChanges(dir, project)).toBe(true)
  })
})
