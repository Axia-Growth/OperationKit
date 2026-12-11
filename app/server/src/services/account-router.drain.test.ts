/**
 * obj 902850 (L-27 B3, part 2): the queue drain is engine-aware.
 *
 * Before, the drain counted free seats across ALL engines and popped that many
 * cards off the front of the queue. With only Claude seats free, a waiting
 * Codex or Gemini card was popped, could not start and was re-queued every 30
 * seconds, while a Claude card behind it waited.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.hoisted(() => {
  // Module state is loaded once on import: point it at a throwaway file first.
  process.env.CC_ACCOUNT_ROUTER_STATE_FILE = `${process.env.TMPDIR ?? '/tmp'}/router-drain-${process.pid}-${Date.now()}.json`
})

import {
  planQueueDrain,
  drainQueueOnce,
  enqueueSession,
  isQueuedForSeat,
  seatQueuedSince,
  removeQueuedSession,
  getQueueDepth,
  dequeueSession,
  recordSessionStart,
  listSeatRecords,
  type AccountKind,
  type QueuedSession,
} from './account-router.js'
import { runtimeWaitFor } from './runtime-wait.js'

const q = (...ids: number[]): QueuedSession[] => ids.map(id => ({ objectiveId: id, queuedAt: '2026-12-11T06:00:00.000Z' }))
const seats = (free: Partial<Record<AccountKind, number>>) => (k: AccountKind) => free[k] ?? 0

describe('planQueueDrain', () => {
  const engines: Record<number, AccountKind[]> = { 1: ['antigravity'], 2: ['codex'], 3: ['claude'], 4: ['claude'], 5: ['claude'] }
  const enginesOf = (id: number) => engines[id] ?? null

  it('skips a card whose engine has no free seat and releases the Claude card behind it', () => {
    // The audit's case: Gemini and Codex cards at the front, only Claude seats free.
    expect(planQueueDrain(q(1, 2, 3), enginesOf, seats({ claude: 2 }))).toEqual([3])
  })

  it('releases nothing when no queued card has a free seat on its engine', () => {
    expect(planQueueDrain(q(1, 2), enginesOf, seats({ claude: 5 }))).toEqual([])
  })

  it('spends one seat per release, per engine, in queue order', () => {
    expect(planQueueDrain(q(3, 1, 4, 5, 2), enginesOf, seats({ claude: 2, codex: 1 }))).toEqual([3, 4, 2])
  })

  it('releases a non-Claude card when its own engine has a seat', () => {
    expect(planQueueDrain(q(1, 2), enginesOf, seats({ antigravity: 1 }))).toEqual([1])
  })

  it('lets a card use a failover engine only when its own engine has none', () => {
    const withFailover = (id: number): AccountKind[] | null => (id === 9 ? ['claude', 'codex'] : enginesOf(id))
    expect(planQueueDrain(q(9, 2), withFailover, seats({ codex: 1 }))).toEqual([9])
    expect(planQueueDrain(q(9, 2), withFailover, seats({ claude: 1, codex: 1 }))).toEqual([9, 2])
  })

  it('treats an unknown card as a Claude card (the old behaviour), and a resolver that throws the same way', () => {
    expect(planQueueDrain(q(77), () => null, seats({ claude: 1 }))).toEqual([77])
    expect(planQueueDrain(q(77), () => null, seats({ codex: 1 }))).toEqual([])
    expect(planQueueDrain(q(77), () => { throw new Error('db gone') }, seats({ claude: 1 }))).toEqual([77])
  })

  it('never releases more cards than there are free seats', () => {
    expect(planQueueDrain(q(3, 4, 5), enginesOf, seats({ claude: 1 }))).toEqual([3])
  })
})

describe('drainQueueOnce', () => {
  beforeEach(() => {
    while (dequeueSession()) { /* empty the queue */ }
  })

  it('leaves a waiting Codex card in place (same position, same waiting time) while Claude cards start', () => {
    enqueueSession(101) // codex
    enqueueSession(102) // claude
    enqueueSession(103) // claude
    const since = seatQueuedSince(101)
    const started: number[] = []
    const enginesOf = (id: number): AccountKind[] => (id === 101 ? ['codex'] : ['claude'])

    expect(drainQueueOnce(id => started.push(id), enginesOf, seats({ claude: 1 }))).toEqual([102])
    expect(started).toEqual([102])
    expect(isQueuedForSeat(101)).toBe(true)
    expect(seatQueuedSince(101)).toBe(since)
    expect(isQueuedForSeat(102)).toBe(false)
    expect(isQueuedForSeat(103)).toBe(true)

    // A tick with no Codex seat never touches the Codex card (it used to be popped and re-queued).
    expect(drainQueueOnce(id => started.push(id), enginesOf, seats({}))).toEqual([])
    expect(getQueueDepth()).toBe(2)

    // A Codex seat frees up: now it starts.
    expect(drainQueueOnce(id => started.push(id), enginesOf, seats({ codex: 1 }))).toEqual([101])
    expect(started).toEqual([102, 101])
    expect(isQueuedForSeat(101)).toBe(false)
  })

  it('the state file keeps the queue across the pass', () => {
    enqueueSession(201)
    drainQueueOnce(() => {}, () => ['grok'], seats({ claude: 3 }))
    const saved = JSON.parse(fs.readFileSync(process.env.CC_ACCOUNT_ROUTER_STATE_FILE!, 'utf8')) as { queue: QueuedSession[] }
    expect(saved.queue.map(x => x.objectiveId)).toEqual([201])
    expect(path.dirname(process.env.CC_ACCOUNT_ROUTER_STATE_FILE!).startsWith(os.tmpdir())).toBe(true)
  })
})

describe('the seat queue is what "Waiting for seat" reads', () => {
  beforeEach(() => {
    while (dequeueSession()) { /* empty the queue */ }
  })

  it('a queued card reads Waiting for seat through the registered source, and stops when it leaves the queue', () => {
    enqueueSession(301)
    const waiting = runtimeWaitFor({ id: 301, status: 'working', session_id: 'cc-301-1', model: null })
    expect(waiting?.state).toBe('waiting_for_seat')
    expect(waiting?.since).toBe(seatQueuedSince(301))
    expect(removeQueuedSession(301)).toBe(true)
    expect(runtimeWaitFor({ id: 301, status: 'working', session_id: 'cc-301-1', model: null })).toBeNull()
    expect(removeQueuedSession(301)).toBe(false)
  })

  it('a worker session that gets a seat is no longer waiting, however it was started', () => {
    const seat = listSeatRecords()[0]
    if (!seat) return // no default seat in this environment: nothing to record a start on
    enqueueSession(302)
    enqueueSession(303)
    recordSessionStart(seat.id, 'cc-302-1794247226000')
    expect(isQueuedForSeat(302)).toBe(false)
    // A reviewer or planner session of the same card is not the worker starting.
    recordSessionStart(seat.id, 'cc-review-303-1794247226000')
    expect(isQueuedForSeat(303)).toBe(true)
  })
})
