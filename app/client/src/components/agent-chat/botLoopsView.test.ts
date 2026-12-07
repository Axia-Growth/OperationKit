import { describe, it, expect } from 'vitest'
import type { LoopFeedItem, LoopsSummary } from '../loops/loops-api'
import { cardsText, lastStep, loopRowMeta, sectionCount, sectionOf, shortWhen, splitBySection } from './botLoopsView'

/* obj 902313 — the rules behind a bot's Calm Loops tab (Figma 36:3635). */

const counts = { needs_you: 0, bots_handling: 0, working: 1, queued: 0, review: 0, done: 2, cancelled: 0, total: 3 }
const row = (id: number, p: Partial<LoopFeedItem> = {}): LoopFeedItem => ({
  id, ref: `L-${id}`, url: '', workspace: 'ops', title: `Loop ${id}`, goal: 'g', state: 'open', display_status: 'working',
  status_label: 'Working', health: 'ok', stuck_reason: null, owner_bot: 'cto', helpers: [], requested_by: null, origin_kind: 'chat',
  card_counts: counts, open_decisions: 0, latest_update: null, last_activity_at: null, last_bot_activity_at: null,
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', completed_at: null, closed_at: null, ...p,
})
const NOW = new Date(2026, 11, 5, 12, 0).getTime() // Sat 5 Dec 2026, noon local

describe('bot Loops tab sections', () => {
  it('puts review in Ready to close, closed and dropped in Closed, everything else in Running', () => {
    expect(sectionOf({ display_status: 'review' })).toBe('review')
    expect(sectionOf({ display_status: 'closed' })).toBe('closed')
    expect(sectionOf({ display_status: 'dropped' })).toBe('closed')
    for (const s of ['needs_you', 'stuck', 'working'] as const) expect(sectionOf({ display_status: s })).toBe('running')
    const split = splitBySection([row(3, { display_status: 'review' }), row(2), row(1, { display_status: 'needs_you' })])
    expect(split.review.map(l => l.id)).toEqual([3])
    expect(split.running.map(l => l.id)).toEqual([2, 1])
  })

  it('counts from the summary when known, else from what is loaded', () => {
    const summary = { counts: { needs_you: 1, stuck: 1, working: 2, review: 4, closed: 5, dropped: 1 } } as LoopsSummary
    expect(sectionCount('review', summary, 0)).toBe(4)
    expect(sectionCount('running', summary, 0)).toBe(4)
    expect(sectionCount('closed', summary, 0)).toBe(6)
    expect(sectionCount('running', null, 2)).toBe(2)
  })
})

describe('row meta', () => {
  it('words cards and the last step in plain language', () => {
    expect(cardsText(0)).toBe('No cards yet')
    expect(cardsText(1)).toBe('1 card')
    expect(cardsText(3)).toBe('3 cards')
    expect(lastStep(row(1, { latest_update: { id: 1, at: '', actor_type: 'bot', actor: 'cto', kind: 'update', body: '\nOpened PR #998\nthen more' } }))).toBe('last: opened PR #998')
    expect(lastStep(row(1))).toBeNull()
    expect(lastStep(row(1, { latest_update: { id: 1, at: '', actor_type: 'bot', actor: 'cto', kind: 'update', body: 'x'.repeat(80) } }))!.endsWith('…')).toBe(true)
  })

  it('short times: clock today, Yesterday, weekday this week, date before', () => {
    expect(shortWhen(new Date(2026, 11, 5, 9, 41).toISOString(), NOW)).toMatch(/9:41/)
    expect(shortWhen(new Date(2026, 11, 4, 9, 0).toISOString(), NOW)).toBe('Yesterday')
    expect(shortWhen(new Date(2026, 11, 1, 9, 0).toISOString(), NOW)).toBe(new Date(2026, 11, 1).toLocaleDateString([], { weekday: 'short' }))
    expect(shortWhen(new Date(2026, 10, 1, 9, 0).toISOString(), NOW)).toBe(new Date(2026, 10, 1).toLocaleDateString([], { month: 'short', day: 'numeric' }))
    expect(shortWhen(null, NOW)).toBe('')
  })

  it('per section: marked complete, running with last step, waiting on you, stuck, closed or dropped', () => {
    const t = new Date(2026, 11, 5, 11, 48).toISOString()
    expect(loopRowMeta(row(1, { display_status: 'review', completed_at: new Date(2026, 11, 5, 8, 12).toISOString() }), NOW).slice(0, 2)).toEqual(['Marked complete', '3 cards'])
    expect(loopRowMeta(row(1, { last_bot_activity_at: t, latest_update: { id: 1, at: t, actor_type: 'bot', actor: 'cto', kind: 'update', body: 'Opened PR #998' } }), NOW)).toEqual(['3 cards', 'last: opened PR #998', '12m ago'])
    expect(loopRowMeta(row(1, { display_status: 'needs_you', open_decisions: 1, last_bot_activity_at: t }), NOW)[0]).toBe('Waiting on your decision')
    expect(loopRowMeta(row(1, { display_status: 'needs_you', card_counts: { ...counts, needs_you: 2 } }), NOW)[0]).toBe('2 cards need you')
    expect(loopRowMeta(row(1, { display_status: 'stuck', stuck_reason: 'No activity for 2 days' }), NOW)[0]).toBe('Stuck: No activity for 2 days')
    expect(loopRowMeta(row(1, { display_status: 'closed', closed_at: new Date(2026, 11, 4, 9, 0).toISOString() }), NOW)).toEqual(['Closed', 'Yesterday'])
    expect(loopRowMeta(row(1, { display_status: 'dropped' }), NOW)[0]).toBe('Dropped')
  })
})
