import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'

// obj 905406 — a worker that hits the per-run turn cap while making progress
// resumes silently; it stops only on a real stall or at the card cost cap.
// Items 1 to 4 of the card each have a describe block below.

const sent: Array<{ sessionId: string; message: string; opts?: { skipJsonl?: boolean; sessionTextOverride?: string } }> = []

vi.mock('../db/index.js', () => ({
  getDb: () => ({ prepare: () => ({ get: () => undefined, run: () => ({ changes: 0 }), all: () => [] }), exec: () => {} }),
}))
vi.mock('./account-router.js', () => ({ pickSeatOfKind: () => ({ id: 'seat' }), seatCount: () => 1, enqueueSession: vi.fn() }))
vi.mock('./model-registry.js', () => ({ getModelEngine: () => 'claude' }))
vi.mock('./session-followup.js', () => ({
  sendFollowUp: (sessionId: string, message: string, _o: Objective, opts?: { skipJsonl?: boolean; sessionTextOverride?: string }) => {
    sent.push({ sessionId, message, opts })
    return sessionId
  },
}))
vi.mock('./session-start-reasons.js', () => ({ noteStartReason: vi.fn() }))
vi.mock('./session-death.js', () => {
  const counter = () => { const m = new Map<string, number>(); return { get: (k: string) => m.get(k), set: (k: string, v: number) => { m.set(k, v) }, delete: (k: string) => { m.delete(k) } } }
  return {
    decideTurnsContinue: ({ count, max }: { count: number; max: number }) => ({ continue: max > 0 && count < max }),
    autoResumeCounts: counter(),
    overloadRetryCounts: counter(),
    overloadRetryPending: new Set<string>(),
    turnsContinueCounts: counter(),
  }
})

const { autoResumeOnTurns } = await import('./session-auto-resume.js')
const { decideTurnCapContinue, turnCapStopMessage, isTurnCapResult, TURN_CAP_STALL_CONTINUES, TURN_CAP_RESUME_TEXT } = await import('./turn-cap-continue.js')
const { measureSegmentProgress } = await import('./stall-watchdog.js')
const { parseTranscriptLines } = await import('./stream-parser.js')

const obj = (id: number): Objective => ({ id, status: 'working', model: null, session_id: `cc-${id}-1` } as unknown as Objective)
const line = (o: unknown) => JSON.stringify(o)
const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const toolResult = (id: string, isError = false) =>
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(isError ? { is_error: true } : {}) }] } })
const capResult = line({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Reached maximum number of turns (150)' })

beforeEach(() => { sent.length = 0 })

describe('item 1: hitting the turn cap while progressing is not an error in the thread', () => {
  it('continues the same session with no AUTO-CONTINUE text and writes only the Continued marker', () => {
    const marks: string[] = []
    const stops: string[] = []
    const outcome = autoResumeOnTurns('cc-1-1', obj(1), {
      progressed: true,
      markContinued: () => marks.push('continued'),
      onStop: (_r, m) => stops.push(m),
    })
    expect(outcome).toBe('continued')
    expect(marks).toEqual(['continued'])
    expect(stops).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0].message).toBe(TURN_CAP_RESUME_TEXT)
    expect(sent[0].message).not.toMatch(/AUTO-CONTINUE/)
    // The resume text is NOT written to the thread: only the marker is.
    expect(sent[0].opts?.skipJsonl).toBe(true)
  })

  it('the thread gets a turnCap-flagged line and a continued marker, never an AUTO-CONTINUE bubble', () => {
    const messages = parseTranscriptLines([
      line({ type: 'prompt', text: 'do the work', timestamp: '2026-12-31T19:00:00.000Z' }),
      capResult,
      line({ type: 'followup', text: 'Continued', continued: true, timestamp: '2026-12-31T19:01:00.000Z' }),
    ])
    const cap = messages.find(m => m.type === 'error')
    expect(cap?.turnCap).toBe(true) // the client renders nothing for it
    const marker = messages.find(m => m.type === 'followup' && m.continued)
    expect(marker).toMatchObject({ continued: true, text: 'Continued' }) // the client renders a grey divider
    expect(messages.some(m => /AUTO-CONTINUE/.test(m.text || ''))).toBe(false)
  })

  it('a real failure still reads as an error: only the turn cap is flagged', () => {
    expect(isTurnCapResult({ subtype: 'error_max_turns' })).toBe(true)
    expect(isTurnCapResult({ result: 'Reached maximum number of turns (150)' })).toBe(true)
    expect(isTurnCapResult({ subtype: 'error_during_execution', result: 'command failed' })).toBe(false)
    const messages = parseTranscriptLines([line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'command failed' })])
    expect(messages[0].type).toBe('error')
    expect(messages[0].turnCap).toBeUndefined()
  })
})

describe('item 2: continue by progress since the last continuation point, not by a fixed count', () => {
  it('a progressing worker is continued far past the old fixed count of 3', () => {
    for (let i = 0; i < 12; i++) expect(autoResumeOnTurns('cc-2-1', obj(2), { progressed: true })).toBe('continued')
    expect(sent).toHaveLength(12)
  })

  it('measures files changed, tests run and results written in the last segment', () => {
    const p = measureSegmentProgress([
      line({ type: 'prompt', text: 'go' }),
      toolUse('a', 'Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }), toolResult('a'),
      toolUse('b', 'Bash', { command: 'npx vitest run src/a.test.ts' }), toolResult('b'),
      toolUse('c', 'Bash', { command: 'git commit -am "wip"' }), toolResult('c'),
      toolUse('d', 'Bash', { command: 'ls -la' }), toolResult('d'),
      capResult,
    ])
    expect(p).toEqual({ filesChanged: 1, testsRun: 1, resultsWritten: 1, progressed: true })
  })

  it('reading and looking around is not progress; a failed edit is not progress', () => {
    const p = measureSegmentProgress([
      line({ type: 'prompt', text: 'go' }),
      toolUse('a', 'Read', { file_path: 'src/a.ts' }), toolResult('a'),
      toolUse('b', 'Bash', { command: 'grep -rn foo src' }), toolResult('b'),
      toolUse('c', 'Edit', { file_path: 'src/a.ts', old_string: 'nope', new_string: 'y' }), toolResult('c', true),
      capResult,
    ])
    expect(p.progressed).toBe(false)
  })

  it('counts only what happened since the last continuation point, and a repeat of the segment before is not progress', () => {
    const edit = [toolUse('a', 'Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }), toolResult('a')]
    const marker = line({ type: 'followup', text: 'Continued', continued: true })
    // Progress before the marker, nothing after it.
    expect(measureSegmentProgress([line({ type: 'prompt', text: 'go' }), ...edit, capResult, marker, capResult]).progressed).toBe(false)
    // The same edit again after the marker: a loop, not progress.
    expect(measureSegmentProgress([line({ type: 'prompt', text: 'go' }), ...edit, capResult, marker, ...edit, capResult]).progressed).toBe(false)
    // A new edit after the marker: progress.
    const next = [toolUse('b', 'Write', { file_path: 'src/b.ts', content: 'new' }), toolResult('b')]
    expect(measureSegmentProgress([line({ type: 'prompt', text: 'go' }), ...edit, capResult, marker, ...next, capResult]).progressed).toBe(true)
  })
})

describe('item 3: stop only on a real stall or the card cost cap, with one plain message', () => {
  it(`stops after ${TURN_CAP_STALL_CONTINUES} continuations in a row with no progress, with one message`, () => {
    const stops: Array<{ reason: string; message: string }> = []
    const ctx = { progressed: false, onStop: (reason: string, message: string) => stops.push({ reason, message }) }
    expect(autoResumeOnTurns('cc-3-1', obj(3), ctx)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-1', obj(3), ctx)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-1', obj(3), ctx)).toBe('exhausted')
    expect(sent).toHaveLength(2)
    expect(stops).toHaveLength(1)
    expect(stops[0].reason).toBe('stall')
    expect(stops[0].message).toMatch(/^Stopped: .*no new progress.*moves to review.*Send a message/)
    expect(stops[0].message).not.toMatch(/error|AUTO-CONTINUE/i)
  })

  it('progress in between resets the stall count', () => {
    const np = { progressed: false }
    expect(autoResumeOnTurns('cc-3-2', obj(3), np)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-2', obj(3), np)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-2', obj(3), { progressed: true })).toBe('continued')
    expect(autoResumeOnTurns('cc-3-2', obj(3), np)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-2', obj(3), np)).toBe('continued')
    expect(autoResumeOnTurns('cc-3-2', obj(3), np)).toBe('exhausted')
  })

  it('stops at the card cost cap even while progressing, with one message that says so', () => {
    const stops: Array<{ reason: string; message: string }> = []
    const outcome = autoResumeOnTurns('cc-3-3', obj(3), {
      progressed: true,
      costCapReason: 'Cost ceiling reached: $50.0000 spent against a $50 ceiling (source: card).',
      onStop: (reason, message) => stops.push({ reason, message }),
    })
    expect(outcome).toBe('exhausted')
    expect(sent).toEqual([])
    expect(stops).toHaveLength(1)
    expect(stops[0].reason).toBe('cost_cap')
    expect(stops[0].message).toMatch(/^Stopped: this card reached its cost cap.*\$50.*Raise the cap or send a message/)
  })

  it('the pure decision: off switch, cost cap, progress, stall', () => {
    expect(decideTurnCapContinue({ enabled: false, progressed: true, noProgressContinues: 0 })).toEqual({ action: 'stop', reason: 'disabled', message: null })
    expect(decideTurnCapContinue({ enabled: true, progressed: true, noProgressContinues: 2 })).toEqual({ action: 'continue', noProgressContinues: 0 })
    expect(decideTurnCapContinue({ enabled: true, progressed: false, noProgressContinues: 0 })).toEqual({ action: 'continue', noProgressContinues: 1 })
    expect(decideTurnCapContinue({ enabled: true, progressed: false, noProgressContinues: 1 })).toEqual({ action: 'continue', noProgressContinues: 2 })
    expect(decideTurnCapContinue({ enabled: true, progressed: false, noProgressContinues: 2 })).toMatchObject({ action: 'stop', reason: 'stall' })
    expect(decideTurnCapContinue({ enabled: true, progressed: true, noProgressContinues: 0, costCapReason: 'cap' })).toMatchObject({ action: 'stop', reason: 'cost_cap' })
    expect(turnCapStopMessage('disabled')).toBeNull()
  })
})

describe('item 4: queued follow-ups are read at the continuation point', () => {
  it('messages queued on the card go to the worker with the continue', () => {
    let taken = 0
    const outcome = autoResumeOnTurns('cc-4-1', obj(4), {
      progressed: true,
      markContinued: () => {},
      takeQueued: () => { taken++; return '[cc-sender] VERIFIED: Operator (owner, typed in UI)\nPlease also update the README.' },
    })
    expect(outcome).toBe('continued')
    expect(taken).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0].opts?.sessionTextOverride).toContain(TURN_CAP_RESUME_TEXT)
    expect(sent[0].opts?.sessionTextOverride).toContain('Please also update the README.')
  })

  it('nothing queued: a plain continue; a stop does not claim the queue', () => {
    expect(autoResumeOnTurns('cc-4-2', obj(4), { progressed: true, markContinued: () => {}, takeQueued: () => null })).toBe('continued')
    expect(sent[0].opts?.sessionTextOverride).toBeUndefined()
    let taken = 0
    expect(autoResumeOnTurns('cc-4-3', obj(4), { progressed: true, costCapReason: 'cap', takeQueued: () => { taken++; return 'x' } })).toBe('exhausted')
    expect(taken).toBe(0)
  })
})
