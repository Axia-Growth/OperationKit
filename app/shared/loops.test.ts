// obj 902217: the ONE loop display-status rule (docs/design/LOOPS.md §4), as a table.
import { describe, it, expect } from 'vitest'
import {
  loopDisplayStatus, loopStatusLabel, loopNeedsPerson, loopTransition, formatLoopId, parseLoopId,
  loopPlainSummary, loopHasPlainSummary, LOOP_PLAIN_SUMMARY_MAX,
  LOOP_DISPLAY_STATUSES, LOOP_DISPLAY_LABELS, LOOP_STATES, type LoopDisplayInput, type LoopDisplayStatus,
} from './loops'

const card = (over: Record<string, unknown> = {}) => ({ status: 'working', spent_usd: 0, ceiling_usd: null, ...over })

const ROWS: Array<[string, LoopDisplayInput, LoopDisplayStatus]> = [
  // open loops: needs_you > stuck > working
  ['open, nothing special', { state: 'open' }, 'working'],
  ['open, healthy, cards running', { state: 'open', health: 'ok', cards: [card(), card({ status: 'queue' })] }, 'working'],
  ['open, open decision on the loop', { state: 'open', open_decisions: 1 }, 'needs_you'],
  ['open, a linked card waits on a sign-off', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'pass' })] }, 'needs_you'],
  ['open, a linked card has a blocker', { state: 'open', cards: [card({ has_blockers: 1 })] }, 'needs_you'],
  ['open, a linked card waits on a secret', { state: 'open', cards: [card({ needs_secret_count: 1 })] }, 'needs_you'],
  ['open, a linked card is over its ceiling', { state: 'open', cards: [card({ spent_usd: 5, ceiling_usd: 5 })] }, 'needs_you'],
  // obj 902432: a review the bots handle is not a person ask; the loop keeps working (its card shows as "bots handling").
  ['open, a bot\'s linked card is back for a review retry', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'fail', bot_owned: true })] }, 'working'],
  ['open, a person\'s own linked card escalated its review (no bot to retry it)', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'fail' })] }, 'needs_you'],
  ['open, the reviewer could not verify a linked card', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable' })] }, 'working'],
  // obj 902452: nothing to answer on a bot's card = the owner bot's, whatever the verdict.
  ['open, a bot\'s linked card review is blocked for another reason (nothing to answer)', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'blocked', blocked_reason: 'preview-infra', bot_owned: true })] }, 'working'],
  ['open, a person\'s own linked card review is blocked for another reason', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'blocked', blocked_reason: 'preview-infra' })] }, 'needs_you'],
  ['open, a bot\'s linked card with an answerable decision', { state: 'open', cards: [card({ status: 'working', open_decision: true, bot_owned: true })] }, 'needs_you'],
  ['open, the owner bot reviews its own passed card', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'pass', bot_owned: true })] }, 'working'],
  ['open, a reviewer-unverifiable card that ALSO waits on a secret still needs you', { state: 'open', cards: [card({ status: 'review', has_pr: true, ai_review_verdict: 'blocked', needs_secret_count: 1 })] }, 'needs_you'],
  ['open, a linked card only awaits its AI review', { state: 'open', cards: [card({ status: 'review', has_pr: true })] }, 'working'],
  ['open, a done card is never an ask', { state: 'open', cards: [card({ status: 'done', has_blockers: 1 })] }, 'working'],
  ['open, pre-counted cards needing a person', { state: 'open', cards_needing_person: 2 }, 'needs_you'],
  ['open, stuck', { state: 'open', health: 'stuck' }, 'stuck'],
  ['open, stuck AND a decision: needs you wins', { state: 'open', health: 'stuck', open_decisions: 1 }, 'needs_you'],
  ['open, stuck AND a card blocker: needs you wins', { state: 'open', health: 'stuck', cards: [card({ has_blockers: true })] }, 'needs_you'],
  // stored states other than open map straight through, whatever else is true
  ['review', { state: 'review' }, 'review'],
  ['review with an open decision is still review', { state: 'review', open_decisions: 3, health: 'stuck' }, 'review'],
  ['closed', { state: 'closed', open_decisions: 1 }, 'closed'],
  ['dropped', { state: 'dropped', health: 'stuck' }, 'dropped'],
]

describe('loopDisplayStatus (design §4 table)', () => {
  it.each(ROWS)('%s', (_name, input, want) => {
    expect(loopDisplayStatus(input)).toBe(want)
  })

  it('every display status is reachable from the table', () => {
    expect(new Set(ROWS.map(r => r[2]))).toEqual(new Set(LOOP_DISPLAY_STATUSES))
  })

  it('every display status has a label', () => {
    for (const s of LOOP_DISPLAY_STATUSES) expect(LOOP_DISPLAY_LABELS[s]).toBeTruthy()
  })
})

describe('loopStatusLabel', () => {
  it('names the person a loop needs, or says "Needs you" to that person', () => {
    expect(loopStatusLabel('needs_you', { personName: 'Dana' })).toBe('Needs Dana')
    expect(loopStatusLabel('needs_you', { personName: 'Dana', viewerIsPerson: true })).toBe('Needs you')
    expect(loopStatusLabel('needs_you')).toBe('Needs you')
    expect(loopStatusLabel('review')).toBe('Complete, waiting for review')
    expect(loopStatusLabel('stuck', { personName: 'Dana' })).toBe('Stuck')
  })
})

describe('loopNeedsPerson (the badge count)', () => {
  it('counts needs_you and review, nothing else', () => {
    expect(LOOP_DISPLAY_STATUSES.filter(loopNeedsPerson)).toEqual(['needs_you', 'review'])
  })
})

describe('loopTransition (design §4 lifecycle)', () => {
  const TABLE: Array<[Parameters<typeof loopTransition>[0], string, string | null]> = [
    ['complete', 'open', 'review'],
    ['complete', 'review', null],
    ['complete', 'closed', null],
    ['close', 'review', 'closed'],
    ['close', 'open', null],
    ['send_back', 'review', 'open'],
    ['send_back', 'open', null],
    ['drop', 'open', 'dropped'],
    ['drop', 'review', 'dropped'],
    ['drop', 'closed', null],
    ['reopen', 'closed', 'open'],
    ['reopen', 'dropped', 'open'],
    ['reopen', 'open', null],
  ]
  it.each(TABLE)('%s from %s → %s', (action, from, to) => {
    expect(loopTransition(action, from as (typeof LOOP_STATES)[number])).toBe(to)
  })
})

describe('loop ids', () => {
  it('formats as L-<id> and parses the forms a person types', () => {
    expect(formatLoopId(12)).toBe('L-12')
    expect(parseLoopId(12)).toBe(12)
    expect(parseLoopId('12')).toBe(12)
    expect(parseLoopId('L-12')).toBe(12)
    expect(parseLoopId(' l12 ')).toBe(12)
    expect(parseLoopId('#12')).toBeNull()
    expect(parseLoopId('L-0')).toBeNull()
    expect(parseLoopId(1.5)).toBeNull()
    expect(parseLoopId(null)).toBeNull()
  })
})

// obj 902218: card groups on a feed row and the feed's status filter.
import { loopCardGroup, loopMatchesStatusFilter, emptyLoopCardCounts, LOOP_STATUS_FILTERS } from './loops'

describe('loopCardGroup', () => {
  it.each([
    ['working', false, 'working'], ['planning', false, 'working'], ['queue', false, 'queued'],
    ['ai_review', false, 'review'], ['review', false, 'review'], ['done', false, 'done'],
    ['cancelled', false, 'cancelled'], ['working', true, 'needs_you'], ['review', true, 'needs_you'],
    ['cancelled', true, 'cancelled'],
  ] as const)('%s (needs person: %s) → %s', (status, needs, group) => {
    expect(loopCardGroup(status, needs)).toBe(group)
  })

  // obj 902432: a hiccup the bots handle is its own visible group; a real ask still wins it.
  it.each([
    ['review', false, true, 'bots_handling'], ['working', false, true, 'bots_handling'],
    ['review', true, true, 'needs_you'], ['done', false, true, 'done'], ['cancelled', false, true, 'cancelled'],
  ] as const)('%s (needs person: %s, bots handling: %s) → %s', (status, needs, bots, group) => {
    expect(loopCardGroup(status, needs, bots)).toBe(group)
  })

  // obj 902850: a card that only waits on the system (seat busy, retry, disk) is work in
  // progress whatever its stored status: Working, never Review. A person's ask still wins.
  it.each([
    ['review', false, false, 'working'], ['ai_review', false, false, 'working'], ['working', false, false, 'working'],
    ['review', false, true, 'working'], ['review', true, false, 'needs_you'], ['queue', false, false, 'queued'],
    ['done', false, false, 'done'], ['cancelled', false, false, 'cancelled'],
  ] as const)('%s waiting on the system (needs person: %s, bots handling: %s) → %s', (status, needs, bots, group) => {
    expect(loopCardGroup(status, needs, bots, true)).toBe(group)
  })

  it('empty counts start at zero for every group', () => {
    expect(emptyLoopCardCounts()).toEqual({ needs_you: 0, bots_handling: 0, working: 0, queued: 0, review: 0, done: 0, cancelled: 0, total: 0 })
  })
})

describe('loopMatchesStatusFilter', () => {
  it('active = open + review; needs_person = needs_you + review; all = everything', () => {
    expect(loopMatchesStatusFilter('active', 'open', 'stuck')).toBe(true)
    expect(loopMatchesStatusFilter('active', 'review', 'review')).toBe(true)
    expect(loopMatchesStatusFilter('active', 'closed', 'closed')).toBe(false)
    expect(loopMatchesStatusFilter('needs_person', 'open', 'needs_you')).toBe(true)
    expect(loopMatchesStatusFilter('needs_person', 'review', 'review')).toBe(true)
    expect(loopMatchesStatusFilter('needs_person', 'open', 'working')).toBe(false)
    expect(loopMatchesStatusFilter('open', 'open', 'needs_you')).toBe(true)
    expect(loopMatchesStatusFilter('open', 'review', 'review')).toBe(false)
    expect(loopMatchesStatusFilter('all', 'dropped', 'dropped')).toBe(true)
    expect(loopMatchesStatusFilter('stuck', 'open', 'stuck')).toBe(true)
    expect(loopMatchesStatusFilter('stuck', 'open', 'working')).toBe(false)
  })

  it('every display status is also a filter', () => {
    for (const s of LOOP_DISPLAY_STATUSES) expect(LOOP_STATUS_FILTERS).toContain(s)
  })
})

// obj 904932: the plain-language line a goal leads with. Stored text or the title; never the goal.
describe('loopPlainSummary / loopHasPlainSummary (obj 904932)', () => {
  it('uses the stored plain summary as clean text', () => {
    const l = { title: 'Goal pages', plain_summary: '  Each **decision** shows `once`.  ' }
    expect(loopPlainSummary(l)).toBe('Each decision shows once.')
    expect(loopHasPlainSummary(l)).toBe(true)
  })

  it('a goal with no plain summary falls back to its title', () => {
    for (const plain_summary of [undefined, null, '', '   ', '**']) {
      expect(loopPlainSummary({ title: ' Goal pages ', plain_summary })).toBe('Goal pages')
      expect(loopHasPlainSummary({ title: 'Goal pages', plain_summary })).toBe(false)
    }
  })

  it('a summary that only repeats the title is not a second line', () => {
    expect(loopHasPlainSummary({ title: 'Goal pages', plain_summary: 'goal pages' })).toBe(false)
    expect(loopPlainSummary({ title: 'Goal pages', plain_summary: 'goal pages' })).toBe('goal pages')
  })

  it('is kept to one short line', () => {
    const out = loopPlainSummary({ title: 't', plain_summary: `${'word '.repeat(80)}` })
    expect(out.length).toBeLessThanOrEqual(LOOP_PLAIN_SUMMARY_MAX)
    expect(out.endsWith('…')).toBe(true)
  })
})
