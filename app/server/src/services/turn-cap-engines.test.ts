import { describe, it, expect, vi } from 'vitest'

// The terminal bridge is not part of what is tested here (and its native module
// is not built in every sandbox).
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { isMaxTurnsResultEvent, detectTurnsExhausted } = await import('./session-death.js')

// obj 902852 — the turn cap beyond Claude.
describe('turn cap on the other engines (obj 902852)', () => {
  it('Grok: our spawn command gives its CLI the same --max-turns, and Codex / Gemini get none', async () => {
    const { buildClaudeCommand } = await import('./session-spawn-command.js')
    const base = { budget: 5, effortLevel: 'normal', maxTurns: 150 }
    expect(buildClaudeCommand({ ...base, engine: 'grok' })).toContain(' --max-turns 150')
    expect(buildClaudeCommand({ ...base, engine: 'claude' })).toContain(' --max-turns 150')
    expect(buildClaudeCommand({ ...base, engine: 'codex' })).not.toContain('max-turns')
    expect(buildClaudeCommand({ ...base, engine: 'antigravity' })).not.toContain('max-turns')
  })

  it('Grok: an `end` event whose stop reason is the turn cap is a max_turns exit', () => {
    expect(isMaxTurnsResultEvent({ type: 'end', stopReason: 'max_turn_requests' })).toBe(true)
    expect(isMaxTurnsResultEvent({ type: 'end', stopReason: 'max_turns' })).toBe(true)
    expect(detectTurnsExhausted([
      JSON.stringify({ type: 'text', data: 'working on it' }),
      JSON.stringify({ type: 'end', stopReason: 'max_turn_requests', usage: { input_tokens: 10 } }),
    ])).toBe(true)
  })

  it('Grok: a normal end, a token stop, a refusal or a cancel is NOT a turn cap', () => {
    for (const stopReason of ['end_turn', 'max_tokens', 'refusal', 'cancelled', '']) {
      expect(isMaxTurnsResultEvent({ type: 'end', stopReason })).toBe(false)
    }
    // Prose about turn limits in a text event never trips it.
    expect(isMaxTurnsResultEvent({ type: 'text', data: 'stopReason max_turn_requests' })).toBe(false)
  })

  it('Gemini (agy): a per-run time limit is recognised as its own stop, not as a turn cap', async () => {
    const { isRunTimeLimitEvent, detectRunTimeLimit } = await import('./session-death.js')
    const timedOut = { event: 'result', result: { status: 'ERROR', error: 'print mode timed out after 6h0m0s' } }
    expect(isRunTimeLimitEvent(timedOut)).toBe(true)
    expect(isRunTimeLimitEvent({ event: 'result', result: { status: 'TIMEOUT' } })).toBe(true)
    expect(isMaxTurnsResultEvent(timedOut)).toBe(false)
    expect(detectRunTimeLimit(['not json', JSON.stringify(timedOut)])).toBe(true)
    // A finished run, another error, a Claude result and junk are not a time limit.
    expect(isRunTimeLimitEvent({ event: 'result', result: { status: 'SUCCESS', response: 'the request timed out once, then worked' } })).toBe(false)
    expect(isRunTimeLimitEvent({ event: 'result', result: { status: 'ERROR', error: 'quota exceeded' } })).toBe(false)
    expect(isRunTimeLimitEvent({ type: 'result', subtype: 'success', result: 'timed out' })).toBe(false)
    expect(isRunTimeLimitEvent(null)).toBe(false)
    expect(detectRunTimeLimit(undefined as unknown as string[])).toBe(false)
  })
})
