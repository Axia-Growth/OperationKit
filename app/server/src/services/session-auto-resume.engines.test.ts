import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'

// obj 902850 (L-27 B3, part 3): the overload retry is no longer Claude-only.
// A Codex / Grok / Gemini card whose session died on an overloaded / 5xx answer
// is retried on the SAME session after the backoff, inside its own engine,
// instead of dropping into review on the first hit. While the backoff counts
// down the card reads "Retrying".
// obj 902852: the turn cap auto-continue covers the engines OUR spawn command
// gives a turn cap (Claude and Grok get --max-turns). Codex and Gemini have no
// turn cap, so they are skipped on purpose; that is asserted too.

const seatCounts: Record<string, number> = { claude: 2, codex: 1, grok: 0, antigravity: 1 }
const sent: Array<{ sessionId: string; message: string; model: string | null | undefined }> = []
let cardStatus = 'working'

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    prepare: () => ({
      get: (id: number) => ({ id, status: cardStatus, model: models[id] ?? null }),
      run: () => ({ changes: 0 }),
      all: () => [],
    }),
    exec: () => {},
  }),
}))
vi.mock('./account-router.js', () => ({
  pickSeatOfKind: () => ({ id: 'seat' }),
  seatCount: (kind: string) => seatCounts[kind] ?? 0,
  enqueueSession: vi.fn(),
}))
vi.mock('./model-registry.js', () => ({
  getModelEngine: (m: string | null | undefined) => (m === 'gpt' ? 'codex' : m === 'grok' ? 'grok' : m === 'neon' ? 'antigravity' : 'claude'),
}))
vi.mock('./session-followup.js', () => ({
  sendFollowUp: (sessionId: string, message: string, o: Objective) => { sent.push({ sessionId, message, model: o.model }); return sessionId },
}))
vi.mock('./session-start-reasons.js', () => ({ noteStartReason: vi.fn() }))
// Counters in memory only: no DB behind this test.
vi.mock('./session-death.js', () => {
  const counter = () => { const m = new Map<string, number>(); return { get: (k: string) => m.get(k), set: (k: string, v: number) => { m.set(k, v) }, delete: (k: string) => { m.delete(k) } } }
  return {
    decideTurnsContinue: ({ count, max }: { count: number; max: number }) => ({ continue: count < max }),
    autoResumeCounts: counter(),
    overloadRetryCounts: counter(),
    overloadRetryPending: new Set<string>(),
    turnsContinueCounts: counter(),
  }
})

const models: Record<number, string | null> = { 1: 'gpt', 2: 'neon', 3: null, 4: 'grok' }
const { autoResumeOnOverload, autoResumeOnTurns, isOverloadRetryPending } = await import('./session-auto-resume.js')
const { runtimeWaitFor } = await import('./runtime-wait.js')

const obj = (id: number): Objective => ({ id, status: 'working', model: models[id], session_id: `cc-${id}-1` } as unknown as Objective)

beforeEach(() => { vi.useFakeTimers(); sent.length = 0; cardStatus = 'working' })
afterEach(() => { vi.useRealTimers() })

describe('autoResumeOnOverload on every engine', () => {
  it.each([[1, 'Codex'], [2, 'Gemini 4 Neon'], [3, 'Claude']])('card %i (%s) is retried on the same session after the backoff', (id) => {
    const sid = `cc-${id}-1`
    expect(autoResumeOnOverload(sid, obj(id))).toBe('retrying')
    expect(isOverloadRetryPending(sid)).toBe(true)
    // The card says so while it waits, with the attempt number.
    expect(runtimeWaitFor({ id, status: 'working', session_id: sid, model: models[id] })).toEqual({
      state: 'retrying',
      reason: 'The AI service was overloaded. Trying again on its own (attempt 1 of 4).',
    })
    expect(sent).toEqual([])
    vi.advanceTimersByTime(5_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionId: sid, model: models[id] }) // same session, same card, same engine
    expect(sent[0].message).toMatch(/^AUTO-RETRY: the AI service returned an overloaded or server error/)
    expect(isOverloadRetryPending(sid)).toBe(false)
    expect(runtimeWaitFor({ id, status: 'working', session_id: sid, model: models[id] })).toBeNull()
  })

  it('stops after four tries, so a lasting outage still reaches a person', () => {
    const sid = 'cc-1-budget'
    for (let i = 0; i < 4; i++) {
      expect(autoResumeOnOverload(sid, obj(1))).toBe('retrying')
      vi.advanceTimersByTime(90_000)
    }
    expect(autoResumeOnOverload(sid, obj(1))).toBe('skipped')
  })

  it('an engine with no seat connected has nothing to retry on', () => {
    expect(autoResumeOnOverload('cc-4-1', obj(4))).toBe('skipped')
    expect(isOverloadRetryPending('cc-4-1')).toBe(false)
  })

  it('does not bring back a card a person moved during the wait', () => {
    expect(autoResumeOnOverload('cc-1-moved', obj(1))).toBe('retrying')
    cardStatus = 'review'
    vi.advanceTimersByTime(5_000)
    expect(sent).toEqual([])
  })
})

describe('autoResumeOnTurns covers the engines we give a turn cap (obj 902852)', () => {
  afterEach(() => { seatCounts.grok = 0 })

  it('continues a Claude card on the same session', () => {
    expect(autoResumeOnTurns('cc-3-turns', obj(3))).toBe('continued')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionId: 'cc-3-turns', model: null })
    // obj 905406: the worker is told to carry on; the text no longer says AUTO-CONTINUE.
    expect(sent[0].message).toMatch(/^Continue exactly where you left off/)
    expect(sent[0].message).not.toMatch(/AUTO-CONTINUE/)
  })

  it('continues a Grok card on the same session, inside its own engine', () => {
    seatCounts.grok = 1
    expect(autoResumeOnTurns('cc-4-turns', obj(4))).toBe('continued')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionId: 'cc-4-turns', model: 'grok' })
  })

  it('a Grok card with no Grok seat is skipped (nothing to run on), never moved to another engine', () => {
    seatCounts.grok = 0
    expect(autoResumeOnTurns('cc-4-noseat', obj(4))).toBe('skipped')
    expect(sent).toEqual([])
  })

  it('stops a Grok card after the same bound as Claude, so a real runaway still reaches review', () => {
    seatCounts.grok = 1
    const outcomes: string[] = []
    while (outcomes.length < 20 && outcomes.at(-1) !== 'exhausted') outcomes.push(autoResumeOnTurns('cc-4-bound', obj(4)))
    expect(outcomes.at(-1)).toBe('exhausted')
    expect(outcomes.length).toBeGreaterThan(1) // it did continue first
    expect(outcomes.slice(0, -1).every(o => o === 'continued')).toBe(true)
  })

  it('Codex and Gemini have no turn cap of ours: skipped, nothing sent', () => {
    expect(autoResumeOnTurns('cc-1-turns', obj(1))).toBe('skipped')
    expect(autoResumeOnTurns('cc-2-turns', obj(2))).toBe('skipped')
    expect(sent).toEqual([])
  })

  it('the engine list is one set', async () => {
    const { TURN_CAP_ENGINES } = await import('./session-auto-resume.js')
    expect([...TURN_CAP_ENGINES].sort()).toEqual(['claude', 'grok'])
  })
})
