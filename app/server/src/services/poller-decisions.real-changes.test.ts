import { describe, it, expect } from 'vitest'
import { classifyNoOpSpawn } from './poller-decisions.js'

// obj 902410 — the live-run failure (card #901745, PR 961): a worker answered
// in ~10s and saved its file from the shell (not the Write/Edit tool), so the
// no-op-spawn guard's Write/Edit-only file count read 0 files and routed the
// card past the AI reviewer straight to human review. `hasRealChanges` carries
// real git evidence (gathered by poller-loop.ts from the worktree / linked PR,
// see worktree-real-changes.ts) into the decision, so this exact shape must
// stop being classified `skip-reviewer`.

const shortSessionIntel = (overrides: Partial<Parameters<typeof classifyNoOpSpawn>[0]> = {}) => ({
  toolCalls: 8,
  filesCreated: 0,
  filesModified: 0,
  durationMs: 10_000,
  ...overrides,
})

describe('classifyNoOpSpawn — real evidence overrides the short-session skip (obj 902410)', () => {
  it('[c2] under 35s, zero Write/Edit tool calls, a file saved from the shell → NOT skip-reviewer', () => {
    // The live-run shape: toolCalls > 0 (the Bash call itself), filesCreated/
    // filesModified still 0 (the shell write bypasses Write/Edit), but the
    // worktree is dirty, so the caller passes hasRealChanges: true.
    const d = classifyNoOpSpawn(shortSessionIntel({ hasRealChanges: true }), 0)
    expect(d.action).not.toBe('skip-reviewer')
    expect(d).toEqual({ isNoOp: false, action: 'none' })
  })

  it('[c3] a short session whose only output is a git commit → NOT skip-reviewer', () => {
    // Same transcript shape as above (a Bash `git commit` call bumps
    // toolCalls, never Write/Edit), but the worktree now has a real commit
    // ahead of origin/main, so the caller again passes hasRealChanges: true.
    const d = classifyNoOpSpawn(shortSessionIntel({ hasRealChanges: true }), 0)
    expect(d.action).not.toBe('skip-reviewer')
  })

  it('[c4] a short reads-only session with an unchanged tree is STILL routed skip-reviewer', () => {
    // The 706967/707614 shape this rule exists for: no real evidence of any
    // change (hasRealChanges: false, or simply omitted by an older caller),
    // so the cheap case must stay cheap.
    expect(classifyNoOpSpawn(shortSessionIntel({ hasRealChanges: false }), 0).action).toBe('skip-reviewer')
    expect(classifyNoOpSpawn(shortSessionIntel(), 0).action).toBe('skip-reviewer')
  })

  it('a non-short session (>=35s) is unaffected by hasRealChanges either way', () => {
    expect(classifyNoOpSpawn(shortSessionIntel({ durationMs: 60_000, hasRealChanges: true }), 0).action).toBe('none')
    expect(classifyNoOpSpawn(shortSessionIntel({ durationMs: 60_000, hasRealChanges: false }), 0).action).toBe('none')
  })
})
