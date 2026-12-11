import { describe, it, expect } from 'vitest'
import type { ObjectiveStatus } from '@operationkit/shared'
import { BOARD_LANES, LANE_META, boardColumnOf, boardLaneOf, isWaitingOnSystem, needsYouCards, orderBoardLanes, reviewNeedsPerson } from './boardColumns'

describe('boardColumnOf', () => {
  const child = (status: ObjectiveStatus) => ({ status })

  it('plain cards sit in their own status', () => {
    expect(boardColumnOf({ status: 'queue' })).toBe('queue')
    expect(boardColumnOf({ status: 'working' })).toBe('working')
    expect(boardColumnOf({ status: 'review' })).toBe('review')
  })

  it('THE FIX: a review delegator with a failed-review child stays in Needs You (obj 704132)', () => {
    expect(boardColumnOf(
      { status: 'review', delegate_mode: 1 },
      [child('review')],
    )).toBe('review')
  })

  it('a review delegator stays in Needs You even if a child is still running', () => {
    expect(boardColumnOf(
      { status: 'review', delegate_mode: 1 },
      [child('working')],
    )).toBe('review')
  })

  it('a working delegator with in-flight workers sits in Working', () => {
    expect(boardColumnOf(
      { status: 'working', delegate_mode: true },
      [child('working'), child('done')],
    )).toBe('working')
  })

  it('a working delegator whose remaining children are at the human gate stays Working (status is working)', () => {
    expect(boardColumnOf(
      { status: 'working', delegate_mode: 1 },
      [child('review'), child('done')],
    )).toBe('working')
  })

  it('an ai_review delegator with in-flight workers is shown as Working', () => {
    expect(boardColumnOf(
      { status: 'ai_review', delegate_mode: 1 },
      [child('queue')],
    )).toBe('working')
  })
})

// obj 900669 — Operator: "the header says two things need me, but many more cards
// sit in the needs-you stage". Needs You must hold only cards that genuinely
// need the human, and the header count must be computed from that same set.
describe('Needs You = cards that genuinely need the human (obj 900669)', () => {
  const child = (status: ObjectiveStatus) => ({ status })
  it('a review card with an agent session still running sits in Working, not Needs You', () => {
    expect(boardColumnOf({ status: 'review', session_id: 'cc-1-123' })).toBe('working')
    expect(boardColumnOf({ status: 'review', session_id: null })).toBe('review')
    expect(boardColumnOf({ status: 'review', session_id: '' })).toBe('review')
  })

  it('a review delegator with a live session of its own is also Working', () => {
    expect(boardColumnOf({ status: 'review', delegate_mode: 1, session_id: 'cc-2-1' }, [child('review')]))
      .toBe('working')
  })

  it("header count equals the Needs You column for Operator's board (12 review rows, 5 with agents running)", () => {
    // Shape of the live board on 2026-11-12: 12 cards had status=review, but
    // five of them had a worker session running (an agent was on them).
    const rows = [
      ...[1, 2, 3, 4, 5].map(id => ({ id, status: 'review' as const, session_id: `cc-${id}-1` })),
      ...[6, 7, 8, 9, 10, 11, 12].map(id => ({ id, status: 'review' as const, session_id: null })),
      { id: 13, status: 'working' as const, session_id: 'cc-13-1' },
      { id: 14, status: 'queue' as const, session_id: null },
    ]
    const column = rows.filter(o => boardColumnOf(o) === 'review')
    const header = needsYouCards(rows)
    expect(header.map(o => o.id)).toEqual(column.map(o => o.id))
    expect(header).toHaveLength(7)
    // None of the five agent-occupied cards is counted or shown as needing Operator.
    expect(header.some(o => o.session_id)).toBe(false)
  })

  it('needsYouCards honours the delegator remap via childrenByParent', () => {
    const rows = [
      { id: 1, status: 'review' as const, delegate_mode: 1, session_id: null },
      { id: 2, status: 'working' as const, delegate_mode: 1, session_id: null },
    ]
    const kids = new Map([[1, [child('working')]], [2, [child('review')]]])
    expect(needsYouCards(rows, kids).map(o => o.id)).toEqual([1])
  })
})

// obj 902312 — the Calm board's five lanes (Figma 36:2923).
describe('boardLaneOf', () => {
  const o = (status: ObjectiveStatus, extra: Record<string, unknown> = {}) => ({ status, session_id: null, ...extra })

  it('desktop order is Planning, Working, Needs you, Ready for review, Done', () => {
    expect(orderBoardLanes(false)).toEqual(BOARD_LANES)
    expect(BOARD_LANES.map(l => LANE_META[l].label)).toEqual(['Planning', 'Working', 'Needs you', 'Ready for review', 'Done'])
  })

  it('a phone keeps the desktop order in its tab row (Figma 38:395: Plan, Working, Needs you, Review, Done)', () => {
    expect(orderBoardLanes(true)).toEqual(BOARD_LANES)
    expect(orderBoardLanes(true).map(l => LANE_META[l].short)).toEqual(['Plan', 'Working', 'Needs you', 'Review', 'Done'])
  })

  it('Needs you is orange and Ready for review is violet', () => {
    expect(LANE_META.needs.tone).toBe('needs')
    expect(LANE_META.ready.tone).toBe('review')
  })

  it('maps each status to a lane', () => {
    expect(boardLaneOf(o('planning'))).toBe('planning')
    expect(boardLaneOf(o('queue'))).toBe('planning')
    expect(boardLaneOf(o('working'))).toBe('working')
    expect(boardLaneOf(o('ai_review'))).toBe('working')
    expect(boardLaneOf(o('done'))).toBe('done')
    expect(boardLaneOf(o('cancelled'))).toBeNull()
  })

  it('a review card with an agent on it stays in Working', () => {
    expect(boardLaneOf(o('review', { session_id: 'cc-1', ai_review_verdict: 'fail' }))).toBe('working')
  })

  it('a review card a person must decide or unblock is Needs you; finished work is Ready for review', () => {
    for (const extra of [
      { ai_review_verdict: 'fail' },
      { ai_review_verdict: 'blocked' },
      { has_blockers: 1 },
      { has_blockers: true },
      { needs_secret: [{ name: 'ACME_KEY' }] },
      { needs_secret: '[{"name":"ACME_KEY"}]' },
      { job_disposition: 'needs_review' },
    ]) {
      expect(reviewNeedsPerson(o('review', extra))).toBe(true)
      expect(boardLaneOf(o('review', extra))).toBe('needs')
    }
    for (const extra of [{}, { ai_review_verdict: 'pass' }, { needs_secret: [] }, { needs_secret: '[]' }, { has_blockers: 0 }]) {
      expect(boardLaneOf(o('review', extra))).toBe('ready')
    }
  })

  it('a delegator with workers in flight is in Working', () => {
    expect(boardLaneOf(o('queue', { delegate_mode: 1 }), [{ status: 'working' }])).toBe('working')
  })

  it('L-27 A5: top-level review cards with an open answerable decision sit in orange Needs you even when ai_review_verdict is pass or null', () => {
    expect(reviewNeedsPerson(o('review', { ai_review_verdict: 'pass', has_open_decision: true }))).toBe(true)
    expect(boardLaneOf(o('review', { ai_review_verdict: 'pass', has_open_decision: true }))).toBe('needs')
    expect(reviewNeedsPerson(o('review', { ai_review_verdict: null, has_open_decision: true }))).toBe(true)
    expect(boardLaneOf(o('review', { ai_review_verdict: null, has_open_decision: true }))).toBe('needs')
    expect(boardLaneOf(o('review', { ai_review_verdict: 'pass', has_open_decision: false }))).toBe('ready')
  })

  it('L-27 A5: bot-handled review_retry failures stay out of human orange Needs you unless another real human ask exists', () => {
    // Bot-owned card with ai_review_verdict='fail' and no human blocker -> bot handles review_retry (Working, not orange Needs you).
    expect(reviewNeedsPerson(o('review', { ai_review_verdict: 'fail', owner_bot: 'operation-kit-dev' }))).toBe(false)
    expect(boardLaneOf(o('review', { ai_review_verdict: 'fail', owner_bot: 'operation-kit-dev' }))).toBe('working')
    expect(boardLaneOf(o('review', { ai_review_verdict: 'fail', bot_owner: 'example-cto' }))).toBe('working')
    expect(boardLaneOf(o('review', {
      ai_review_verdict: 'fail',
      current_owner: { bot: null, handed_off_from_bot: 'operation-kit-dev' },
    }))).toBe('working')

    // A real human blocker or open decision on that same bot-owned card still puts it in orange Needs you.
    expect(boardLaneOf(o('review', { ai_review_verdict: 'fail', owner_bot: 'operation-kit-dev', has_open_decision: true }))).toBe('needs')
    expect(boardLaneOf(o('review', { ai_review_verdict: 'fail', owner_bot: 'operation-kit-dev', needs_secret: [{ name: 'API_KEY' }] }))).toBe('needs')

    // A human-owned card with ai_review_verdict='fail' still stays in orange Needs you.
    expect(boardLaneOf(o('review', { ai_review_verdict: 'fail', owner_bot: null, agent_context: 'general' }))).toBe('needs')
  })
})

// obj 902850 (L-27 B3, part 5): a card that only waits on the system sits in
// Working (or Planning when it has not started), never in Ready for review.
describe('waiting states and their lane', () => {
  const seat = { state: 'waiting_for_seat', reason: 'Every Codex account is busy or at its limit.' } as const
  const retry = { state: 'retrying', reason: 'The AI service was overloaded.' } as const
  const disk = { state: 'blocked', reason: 'The server is out of disk space.' } as const
  const queued = { state: 'queued', reason: 'Not started yet.' } as const

  it.each([
    ['Waiting for seat', seat], ['Retrying', retry], ['Blocked', disk],
  ] as const)('%s: a review card with nobody on it is Working, never Ready for review', (_name, runtime_wait) => {
    expect(boardLaneOf({ status: 'review', runtime_wait })).toBe('working')
    expect(boardLaneOf({ status: 'review', ai_review_verdict: 'pass', runtime_wait })).toBe('working')
    expect(boardLaneOf({ status: 'review', runtime_wait })).not.toBe('ready')
    expect(isWaitingOnSystem({ runtime_wait })).toBe(true)
  })

  it('the stored status still decides everything else: working stays Working, queue stays Planning, done stays Done', () => {
    expect(boardLaneOf({ status: 'working', session_id: 'cc-1-1', runtime_wait: seat })).toBe('working')
    expect(boardLaneOf({ status: 'working', runtime_wait: retry })).toBe('working')
    expect(boardLaneOf({ status: 'queue', runtime_wait: seat })).toBe('planning')
    expect(boardLaneOf({ status: 'queue', runtime_wait: queued })).toBe('planning')
    expect(boardLaneOf({ status: 'ai_review', runtime_wait: disk })).toBe('working')
    expect(boardLaneOf({ status: 'done', runtime_wait: seat })).toBe('done')
  })

  it("a person's ask wins: a waiting card with an open decision, a blocker or a failed review still needs you", () => {
    expect(boardLaneOf({ status: 'review', runtime_wait: seat, has_open_decision: true })).toBe('needs')
    expect(boardLaneOf({ status: 'review', runtime_wait: seat, has_blockers: 1 })).toBe('needs')
    expect(boardLaneOf({ status: 'review', runtime_wait: seat, ai_review_verdict: 'blocked' })).toBe('needs')
    expect(boardLaneOf({ status: 'review', runtime_wait: seat, ai_review_verdict: 'fail' })).toBe('needs')
  })

  it('Queued is a card that has not started, not a system wait: a plain review card is still Ready for review', () => {
    expect(isWaitingOnSystem({ runtime_wait: queued })).toBe(false)
    expect(isWaitingOnSystem({ runtime_wait: null })).toBe(false)
    expect(isWaitingOnSystem({})).toBe(false)
    expect(boardLaneOf({ status: 'review', runtime_wait: null })).toBe('ready')
    expect(boardLaneOf({ status: 'review' })).toBe('ready')
  })
})
