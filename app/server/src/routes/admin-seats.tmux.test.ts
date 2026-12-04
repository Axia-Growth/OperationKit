// Pins obj 902001: the seat-login tmux calls in admin-seats.ts never go through a
// shell. CodeQL flagged `execSync(\`tmux capture-pane ... -t ${tmuxName}\`)` as
// js/command-line-injection (critical) because tmuxName is built from req.params.id.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const calls: Array<{ cmd: string; args: readonly string[] }> = []
let nextResult: { status: number | null; stdout: string; error?: Error } = { status: 0, stdout: '' }

// Same as the other seat tests: the ws module pulls in the terminal bridge.
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))

vi.mock('child_process', async (orig) => {
  const real = await orig<typeof import('child_process')>()
  return {
    ...real,
    spawnSync: (cmd: string, args: readonly string[] = []) => {
      calls.push({ cmd, args })
      return { status: nextResult.status, stdout: nextResult.stdout, stderr: '', error: nextResult.error, pid: 1, output: [], signal: null }
    },
    execSync: () => { throw new Error('admin-seats.ts must not call execSync') },
  }
})

const { capturePane, seatLoginTmuxName } = await import('./admin-seats.js')

const SRC = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'admin-seats.ts'), 'utf-8')

describe('admin-seats tmux calls take argument arrays (obj 902001)', () => {
  beforeEach(() => { calls.length = 0; nextResult = { status: 0, stdout: '' } })

  it('has no shell call left: no execSync / exec, no tmux command string', () => {
    expect(SRC).not.toMatch(/\bexecSync\b/)
    expect(SRC).not.toMatch(/\bexec\(/)
    // A template or quoted string that starts a tmux command would be a shell string.
    expect(SRC).not.toMatch(/[`'"]tmux\s+(-|[a-z]+-[a-z]+)/)
    expect(SRC).not.toMatch(/shell:\s*true/)
  })

  it('capturePane passes the target as its own argument', () => {
    nextResult = { status: 0, stdout: 'pane text\n' }
    expect(capturePane('seat-login-s1')).toBe('pane text\n')
    expect(calls).toEqual([{ cmd: 'tmux', args: ['capture-pane', '-p', '-J', '-t', 'seat-login-s1'] }])
  })

  it('capturePane returns empty text when tmux fails or is missing', () => {
    nextResult = { status: 1, stdout: 'ignored' }
    expect(capturePane('seat-login-s1')).toBe('')
    nextResult = { status: null, stdout: '', error: new Error('spawnSync tmux ENOENT') }
    expect(capturePane('seat-login-s1')).toBe('')
  })

  it('a hostile id never becomes a tmux name', () => {
    expect(seatLoginTmuxName('s1')).toBe('seat-login-s1')
    expect(seatLoginTmuxName('ccuser-2_a')).toBe('seat-login-ccuser-2_a')
    for (const bad of ['s1; rm -rf /', '$(id)', 'a`b`', 's1:0', 's1.1', 'a b', '', 'x'.repeat(65), 'a\nb']) {
      expect(seatLoginTmuxName(bad)).toBeNull()
    }
  })
})
