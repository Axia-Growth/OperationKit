import { describe, it, expect } from 'vitest'
import { emptyLoopCardCounts } from '@operationkit/shared'
import { LOOP_STRIP, cardCountText, decisionCountText, entryTime, requesterLabel, requestersOf, stripCount, stripStatusFilter } from './loop-view'
import type { LoopFeedItem, LoopsSummary } from './loops-api'

/* obj 902222 — the pure rules behind the loops feed and the bot Loops tab
   (docs/design/LOOPS.md §9.1 / §9.2). */

const summary: LoopsSummary = {
  workspace: null,
  counts: { needs_you: 2, stuck: 1, working: 5, review: 3, closed: 7, dropped: 2 },
  needs_person: 5,
  active: 11,
  truncated: false,
}

function loop(p: Partial<LoopFeedItem> = {}): LoopFeedItem {
  return {
    id: 12, ref: 'L-12', url: 'https://x/loops/12', workspace: 'ops', title: 'Knowledge base update', goal: 'Memory is rebuilt',
    state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null, owner_bot: 'okit-dev',
    helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', card_counts: emptyLoopCardCounts(), open_decisions: 0,
    latest_update: null, last_activity_at: '2026-12-04 10:00:00', last_bot_activity_at: '2026-12-03 09:00:00',
    created_at: '2026-12-01 08:00:00', updated_at: '2026-12-04 10:00:00', completed_at: null, closed_at: null, ...p,
  }
}

describe('status strip (design §9.1)', () => {
  it('reads Needs you · Waiting for review · Stuck · Working · Closed, in that order', () => {
    expect(LOOP_STRIP.map(c => c.label)).toEqual(['Needs you', 'Waiting for review', 'Stuck', 'Working', 'Closed'])
  })

  it('"Needs you" counts review too; review is also shown on its own; Closed has no number', () => {
    expect(stripCount(summary, 'needs_person')).toBe(5)
    expect(stripCount(summary, 'review')).toBe(3)
    expect(stripCount(summary, 'stuck')).toBe(1)
    expect(stripCount(summary, 'working')).toBe(5)
    expect(LOOP_STRIP.find(c => c.key === 'closed')!.counted).toBe(false)
    expect(stripCount(null, 'working')).toBeNull()
  })

  it('maps each chip to the feed status filter the API accepts', () => {
    expect(stripStatusFilter(null)).toEqual(['active'])
    expect(stripStatusFilter('needs_person')).toEqual(['needs_person'])
    expect(stripStatusFilter('review')).toEqual(['review'])
    expect(stripStatusFilter('stuck')).toEqual(['stuck'])
    expect(stripStatusFilter('working')).toEqual(['working'])
    expect(stripStatusFilter('closed')).toEqual(['closed', 'dropped'])
  })
})

describe('entry text', () => {
  it('card counts: "3 working · 1 in review · 8 done", zeros left out', () => {
    expect(cardCountText({ ...emptyLoopCardCounts(), working: 3, review: 1, done: 8, total: 12 })).toBe('3 working · 1 in review · 8 done')
    expect(cardCountText({ ...emptyLoopCardCounts(), needs_you: 1, queued: 2, cancelled: 1, total: 4 })).toBe('1 needs you · 2 queued · 1 cancelled')
    expect(cardCountText({ ...emptyLoopCardCounts(), needs_you: 2, total: 2 })).toBe('2 need you')
    expect(cardCountText(emptyLoopCardCounts())).toBe('No cards yet')
  })

  it('"1 decision" only when one is open', () => {
    expect(decisionCountText(0)).toBeNull()
    expect(decisionCountText(1)).toBe('1 decision')
    expect(decisionCountText(3)).toBe('3 decisions')
  })

  it('who asked: the person ("You" for the viewer), or "High Agency" for a wake', () => {
    expect(requesterLabel(loop())).toBe('operator')
    expect(requesterLabel(loop(), 1)).toBe('You')
    expect(requesterLabel(loop({ requested_by: null, origin_kind: 'wake' }))).toBe('High Agency')
    expect(requesterLabel(loop({ requested_by: null, origin_kind: 'import' }))).toBe('Imported')
    expect(requesterLabel(loop({ requested_by: { id: 9, username: null } }))).toBe('User 9')
  })

  it('the org feed shows any activity; a bot tab shows the bot\'s own', () => {
    expect(entryTime(loop(), 'activity')).toBe('2026-12-04 10:00:00')
    expect(entryTime(loop(), 'bot')).toBe('2026-12-03 09:00:00')
    expect(entryTime(loop({ last_bot_activity_at: null }), 'bot')).toBe('2026-12-01 08:00:00')
  })

  it('requesters of a page, once each, by name', () => {
    expect(requestersOf([
      loop({ requested_by: { id: 2, username: 'zoe' } }),
      loop({ requested_by: { id: 1, username: 'operator' } }),
      loop({ requested_by: { id: 2, username: 'zoe' } }),
      loop({ requested_by: null, origin_kind: 'wake' }),
    ])).toEqual([{ id: 1, name: 'operator' }, { id: 2, name: 'zoe' }])
  })
})
