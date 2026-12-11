/**
 * obj 902850 (L-27 B3, part 1): a `working` card that waits for a seat stays
 * `working`, and the queue drain resumes its own session when a seat is free.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { drainEnginesForCard, resumeSeatWaitingCard, SEAT_FREE_RESUME_MESSAGE, type SeatWaitDeps } from './seat-wait.js'
import type { SeatKind } from './seat-pool.js'

let db: Database.Database
let calls: string[]
let queued: Set<number>

beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE objectives (id INTEGER PRIMARY KEY, status TEXT, session_id TEXT, model TEXT, deleted_at TEXT, updated_at TEXT)')
  calls = []
  queued = new Set()
})

function seed(id: number, status: string, sessionId: string | null = `cc-${id}-1`) {
  db.prepare('INSERT INTO objectives (id, status, session_id) VALUES (?, ?, ?)').run(id, status, sessionId)
}
const statusOf = (id: number) => (db.prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status

function deps(over: Partial<SeatWaitDeps> = {}): SeatWaitDeps {
  return {
    db,
    hasPendingFollowUps: () => false,
    deliverQueued: (o) => { calls.push(`deliver:${o.id}`); return true },
    resume: (o, m) => { calls.push(`resume:${o.id}:${m === SEAT_FREE_RESUME_MESSAGE ? 'seat-free' : 'other'}`) },
    sessionState: () => 'dead',
    isQueuedForSeat: (id) => queued.has(id),
    broadcast: (o: Objective) => { calls.push(`broadcast:${o.id}:${o.status}`) },
    ...over,
  }
}

describe('resumeSeatWaitingCard', () => {
  it('delivers the parked messages to the SAME session and leaves the card working', () => {
    seed(1, 'working')
    expect(resumeSeatWaitingCard(1, deps({ hasPendingFollowUps: () => true }))).toBe('resumed')
    expect(calls).toEqual(['deliver:1'])
    expect(statusOf(1)).toBe('working')
  })

  it('with no parked message, resumes the session with a plain "a seat is free" note', () => {
    seed(2, 'working')
    expect(resumeSeatWaitingCard(2, deps())).toBe('resumed')
    expect(calls).toEqual(['resume:2:seat-free', 'broadcast:2:working'])
    expect(statusOf(2)).toBe('working')
  })

  it('still no seat (it went to another card): the card stays working and waiting, never review', () => {
    seed(3, 'working')
    queued.add(3) // sendFollowUp re-queued it before throwing
    const busy = () => { throw Object.assign(new Error('No healthy Codex seat'), { name: 'FollowUpQueuedError' }) }
    expect(resumeSeatWaitingCard(3, deps({ resume: busy }))).toBe('waiting')
    expect(statusOf(3)).toBe('working')
    expect(calls).toEqual(['broadcast:3:working'])
    // Same when the parked messages could not be delivered for lack of a seat.
    calls.length = 0
    expect(resumeSeatWaitingCard(3, deps({ hasPendingFollowUps: () => true, deliverQueued: () => false }))).toBe('waiting')
    expect(statusOf(3)).toBe('working')
  })

  it('a session that is already running is left alone', () => {
    seed(4, 'working')
    expect(resumeSeatWaitingCard(4, deps({ sessionState: () => 'working' }))).toBe('running')
    expect(calls).toEqual([])
  })

  it('a failure that is not a busy seat is reported, and the card is not touched (the poller routes it)', () => {
    seed(5, 'working')
    expect(resumeSeatWaitingCard(5, deps({ resume: () => { throw new Error('worktree missing') } }))).toBe('failed')
    expect(statusOf(5)).toBe('working')
  })

  it('is not for cards in any other status: the drain starts those the usual way', () => {
    for (const [id, status] of [[6, 'review'], [7, 'queue'], [8, 'done'], [9, 'cancelled'], [10, 'ai_review']] as const) {
      seed(id, status)
      expect(resumeSeatWaitingCard(id, deps({ hasPendingFollowUps: () => true }))).toBe('not_applicable')
      expect(statusOf(id)).toBe(status)
    }
    expect(resumeSeatWaitingCard(404, deps())).toBe('not_applicable')
    expect(calls).toEqual([])
  })

  it('a working card with no session at all cannot be resumed: it is handed to the usual start', () => {
    seed(11, 'working', null)
    expect(resumeSeatWaitingCard(11, deps())).toBe('not_applicable')
    // `review` is a status the drain's start request really starts from; `working` is not.
    expect(statusOf(11)).toBe('review')
    expect(calls).toEqual([])
  })
})

describe('drainEnginesForCard', () => {
  const engineOf = (model: string | null): SeatKind => (model === 'gpt' ? 'codex' : model === 'neon' ? 'antigravity' : 'claude')
  const failover = () => ['claude', 'codex', 'grok'] as const

  it('a working card resumes its own session, so only its own engine counts', () => {
    expect(drainEnginesForCard({ status: 'working', model: 'gpt' }, engineOf, failover)).toEqual(['codex'])
  })
  it('a card that starts fresh may use a failover engine after its own', () => {
    expect(drainEnginesForCard({ status: 'review', model: 'gpt' }, engineOf, failover)).toEqual(['codex', 'claude', 'grok'])
    expect(drainEnginesForCard({ status: 'queue', model: null }, engineOf, () => [])).toEqual(['claude'])
  })
  it('a Gemini 4 Neon card never leaves its engine', () => {
    expect(drainEnginesForCard({ status: 'review', model: 'neon' }, engineOf, failover)).toEqual(['antigravity'])
  })
  it('a card that is gone is unknown', () => {
    expect(drainEnginesForCard(undefined, engineOf, failover)).toBeNull()
  })
})
