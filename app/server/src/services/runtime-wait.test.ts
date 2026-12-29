/** obj 902850 (L-27 B3): the waiting state a card shows is derived, in a fixed order, from server facts. */
import { describe, it, expect } from 'vitest'
import { isSystemWait, RUNTIME_WAIT_LABEL, RUNTIME_WAIT_STATES, runtimeWaitLabel } from '@operationkit/shared'
import { runtimeWaitFor, type RuntimeWaitSources } from './runtime-wait.js'

const none: RuntimeWaitSources = {}
const card = (over: Partial<Parameters<typeof runtimeWaitFor>[0]> = {}) => ({ id: 7, status: 'working', session_id: 'cc-7-1', model: null, ...over })

describe('runtimeWaitFor', () => {
  it('a running card with nothing waiting is not waiting', () => {
    expect(runtimeWaitFor(card(), none)).toBeNull()
    expect(runtimeWaitFor(card({ status: 'review' }), none)).toBeNull()
  })

  it('in the seat queue = Waiting for seat, with when it began and what happens next', () => {
    const w = runtimeWaitFor(card(), { seatQueuedSince: id => (id === 7 ? '2026-12-11T06:00:00.000Z' : null) })
    expect(w).toMatchObject({ state: 'waiting_for_seat', since: '2026-12-11T06:00:00.000Z' })
    expect(w?.reason).toMatch(/account is busy or at its limit/)
    expect(w?.reason).toMatch(/starts again on its own/)
    expect(runtimeWaitFor(card({ id: 8 }), { seatQueuedSince: id => (id === 7 ? 'x' : null) })).toBeNull()
  })

  it('a review card in the seat queue is waiting too (it is never "Ready for review")', () => {
    const w = runtimeWaitFor(card({ status: 'review' }), { seatQueuedSince: () => '2026-12-11T06:00:00.000Z' })
    expect(w?.state).toBe('waiting_for_seat')
    expect(isSystemWait(w)).toBe(true)
  })

  it('a scheduled overload retry = Retrying, with the attempt number', () => {
    const w = runtimeWaitFor(card(), { overloadRetry: sid => (sid === 'cc-7-1' ? { attempt: 2, max: 4 } : null) })
    expect(w).toMatchObject({ state: 'retrying' })
    expect(w?.reason).toBe('The AI service was overloaded. Trying again on its own (attempt 2 of 4).')
    // No session: nothing can be retrying.
    expect(runtimeWaitFor(card({ session_id: null }), { overloadRetry: () => ({ attempt: 1, max: 4 }) })).toBeNull()
  })

  it('on the disk waiting list = Blocked, and that wins over the seat queue', () => {
    const w = runtimeWaitFor(card(), { diskWaiting: () => true, seatQueuedSince: () => '2026-12-11T06:00:00.000Z' })
    expect(w?.state).toBe('blocked')
    expect(w?.reason).toMatch(/out of disk space/)
  })

  it('a queue card is Queued (with its auto-start note when there is one), and is not a system wait', () => {
    expect(runtimeWaitFor(card({ status: 'queue', session_id: null }), none)).toEqual({ state: 'queued', reason: 'Not started yet.' })
    const noted = runtimeWaitFor(card({ status: 'queue', session_id: null, auto_start_note: ' No time limit is set. ' }), none)
    expect(noted).toEqual({ state: 'queued', reason: 'No time limit is set.' })
    expect(isSystemWait(noted)).toBe(false)
    // Told to start but every seat is busy: that is the more useful thing to say.
    expect(runtimeWaitFor(card({ status: 'queue', session_id: null }), { seatQueuedSince: () => 'x' })?.state).toBe('waiting_for_seat')
  })

  it('a finished card is never waiting, whatever the sources say', () => {
    const all: RuntimeWaitSources = { diskWaiting: () => true, seatQueuedSince: () => 'x', overloadRetry: () => ({ attempt: 1, max: 4 }) }
    expect(runtimeWaitFor(card({ status: 'done' }), all)).toBeNull()
    expect(runtimeWaitFor(card({ status: 'cancelled' }), all)).toBeNull()
  })

  it('a source that throws reads as "not waiting", never as an error', () => {
    const broken: RuntimeWaitSources = {
      diskWaiting: () => { throw new Error('no settings table') },
      seatQueuedSince: () => { throw new Error('state file unreadable') },
      overloadRetry: () => { throw new Error('boom') },
    }
    expect(runtimeWaitFor(card(), broken)).toBeNull()
  })

  it('every state has plain words with no dash used as punctuation', () => {
    for (const s of RUNTIME_WAIT_STATES) {
      expect(RUNTIME_WAIT_LABEL[s]).toMatch(/^[A-Z][a-z ]+$/)
      expect(runtimeWaitLabel({ state: s, reason: 'x' })).toBe(RUNTIME_WAIT_LABEL[s])
    }
    const reasons = [
      runtimeWaitFor(card(), { diskWaiting: () => true }),
      runtimeWaitFor(card(), { seatQueuedSince: () => 'x' }),
      runtimeWaitFor(card(), { overloadRetry: () => ({ attempt: 1, max: 4 }) }),
      runtimeWaitFor(card({ status: 'queue' }), none),
    ].map(w => w!.reason)
    for (const r of reasons) expect(r).not.toMatch(/[—–]| - /)
  })
})
