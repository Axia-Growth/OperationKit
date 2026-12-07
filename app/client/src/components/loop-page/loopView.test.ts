import { describe, it, expect } from 'vitest'
import {
  CARD_GROUP_TONE, LOOP_CHIP, botsHandlingNote, cardTree, dayAndTime, groupTimeline, groupedCards, loopSummaryLine, originLink, originalGoal, outcomeLacksEvidence,
  parseCardList, reviewPrs, reviewWarnings, type LoopCardView, type LoopEventView,
} from './loopView'

/* obj 902223 — the loop page's pure view rules (design §9.3, §9.4, §6). */

function card(id: number, over: Partial<LoopCardView> = {}): LoopCardView {
  return {
    id, title: `Card ${id}`, status: 'working', group: 'working', needs_you: [], parent_id: null, pr_url: null, pr_number: null,
    prs: [], final_summary: null, inherited_from: null, linked_by: 'user:1', linked_at: '2026-12-04T10:00:00Z', updated_at: null, ...over,
  }
}

function ev(id: number, kind: string, over: Partial<LoopEventView> = {}): LoopEventView {
  return { id, loop_id: 1, at: '2026-12-04T10:00:00Z', actor_type: 'system', actor: 'loop-sweep', kind, ...over }
}

describe('cards: grouped Needs you / Working / Queued / Done / Cancelled, children under their parent', () => {
  it('indents an inherited child under its parent and keeps the subtree together', () => {
    const rows = cardTree([card(30, { inherited_from: 10, parent_id: 10 }), card(10), card(20), card(31, { inherited_from: 30, parent_id: 30 })])
    expect(rows.map(r => [r.card.id, r.depth])).toEqual([[10, 0], [30, 1], [31, 2], [20, 0]])
  })

  it('a child whose parent is in another group is a top row there', () => {
    const groups = groupedCards([card(10, { status: 'done', group: 'done' }), card(11, { parent_id: 10, inherited_from: 10 })])
    expect(groups.map(g => [g.key, g.rows.map(r => [r.card.id, r.depth])])).toEqual([['working', [[11, 0]]], ['done', [[10, 0]]]])
  })

  it('orders the groups as the design does and folds in-review cards into Working', () => {
    const groups = groupedCards([
      card(1, { status: 'cancelled', group: 'cancelled' }),
      card(2, { status: 'review', group: 'review' }),
      card(3, { status: 'queue', group: 'queued' }),
      card(4, { status: 'review', group: 'needs_you', needs_you: ['sign_off'] }),
      card(5, { status: 'done', group: 'done' }),
    ])
    expect(groups.map(g => g.key)).toEqual(['needs_you', 'working', 'queued', 'done', 'cancelled'])
  })

  it('obj 902432: a card the bots are handling is its own visible group, right under Needs you, with its note', () => {
    const groups = groupedCards([
      card(1, { status: 'review', group: 'review' }),
      card(2, { status: 'review', group: 'bots_handling', bots_handling: 'reviewer_unverifiable' }),
      card(3, { status: 'review', group: 'needs_you', needs_you: ['decision'] }),
    ])
    expect(groups.map(g => [g.key, g.label])).toEqual([['needs_you', 'Needs you'], ['bots_handling', 'Bots handling'], ['working', 'Working']])
    expect(botsHandlingNote(groups[1].rows[0].card)).toBe('Reviewer could not check it; bots are retrying')
    expect(botsHandlingNote(card(4))).toBeNull()
    expect(CARD_GROUP_TONE.bots_handling).not.toBe(CARD_GROUP_TONE.needs_you)
  })

  it('a parent cycle never loses a card', () => {
    const rows = cardTree([card(1, { parent_id: 2 }), card(2, { parent_id: 1 })])
    expect(rows.map(r => r.card.id).sort()).toEqual([1, 2])
  })
})

describe('timeline: mirrored card moves are grouped', () => {
  it('folds consecutive card_status items with the same target into one', () => {
    const items = groupTimeline([
      ev(9, 'update', { actor_type: 'bot', actor: 'dev', body: 'Done: importer.' }),
      ev(8, 'card_status', { objective_id: 1, meta: { to: 'done' } }),
      ev(7, 'card_status', { objective_id: 2, meta: { to: 'done' } }),
      ev(6, 'card_status', { objective_id: 3, meta: { to: 'done' } }),
      ev(5, 'card_status', { objective_id: 4, meta: { to: 'review' } }),
      ev(4, 'created'),
    ])
    expect(items.map(i => (i.type === 'event' ? i.event.kind : `${i.events.length}x${i.to}`))).toEqual(['update', '3xdone', 'card_status', 'created'])
  })

  it('a single move stays a plain item', () => {
    const items = groupTimeline([ev(2, 'card_status', { meta: { status: 'done' } }), ev(1, 'update')])
    expect(items.map(i => i.type)).toEqual(['event', 'event'])
  })
})

describe('review view', () => {
  const outcomes = [
    { criterion: 'Importer runs nightly', evidence: 'PR 12 merged, card #10 done', card_ids: [10], pr_urls: ['https://github.com/acme/app/pull/12'] },
    { criterion: 'Docs written', evidence: '' },
    { criterion: 'Old notes moved', evidence: '', pr_urls: ['https://github.com/acme/app/pull/99'] },
  ]
  const cards = [
    card(10, { status: 'done', group: 'done', prs: [{ pr_number: 12, pr_url: 'https://github.com/acme/app/pull/12', repo: 'acme/app', state: 'merged' }] }),
    card(11, { status: 'done', group: 'done', prs: [{ pr_number: 13, pr_url: 'https://github.com/acme/app/pull/13', repo: 'acme/app', state: 'open' }] }),
    card(12, { status: 'cancelled', group: 'cancelled' }),
  ]

  it('lists every PR once with its GitHub state; an outcome PR on no linked card is "unknown"', () => {
    expect(reviewPrs({ cards, completion_outcomes: outcomes }).map(p => [p.label, p.state])).toEqual([
      ['app PR 12', 'merged'], ['app PR 13', 'open'], ['PR 99', 'unknown'],
    ])
  })

  it('warns about an unmerged PR, a cancelled card, a goal change, an outcome without evidence and hidden cards', () => {
    const w = reviewWarnings({
      cards, completion_outcomes: outcomes, hidden_cards: 2,
      goal_changes: [{ id: 1, at: '2026-12-01T00:00:00Z', actor_type: 'bot', actor: 'dev', old_goal: 'Old', new_goal: 'New' }],
    })
    expect(w.map(x => x.key)).toEqual(['unmerged_pr', 'unknown_pr', 'cancelled_card', 'goal_changed', 'no_evidence', 'hidden_cards'])
    expect(w.find(x => x.key === 'no_evidence')?.text).toBe('1 outcome line has no evidence.')
    expect(w.find(x => x.key === 'cancelled_card')?.text).toContain('#12')
  })

  it('no warnings when everything is merged and evidenced', () => {
    expect(reviewWarnings({ cards: [cards[0]], completion_outcomes: [outcomes[0]], hidden_cards: 0, goal_changes: [] })).toEqual([])
  })

  it('an outcome lacks evidence only with no text, no card and no PR', () => {
    expect(outcomes.map(outcomeLacksEvidence)).toEqual([false, true, false])
  })

  it('the original goal is the first change\'s old goal', () => {
    expect(originalGoal({ goal: 'Third', goal_changes: [
      { id: 1, at: '', actor_type: 'bot', actor: 'dev', old_goal: 'First', new_goal: 'Second' },
      { id: 2, at: '', actor_type: 'bot', actor: 'dev', old_goal: 'Second', new_goal: 'Third' },
    ] })).toBe('First')
    expect(originalGoal({ goal: 'Only', goal_changes: [] })).toBe('Only')
  })
})

describe('the asking message links to where it came from', () => {
  it('maps each origin kind', () => {
    expect(originLink('chat:55', 'operation-kit-dev')).toEqual({ to: '/chat/operation-kit-dev', label: 'Open the chat' })
    expect(originLink('card:902177', 'x')?.to).toBe('/o/902177')
    expect(originLink('wake:12', 'x')?.to).toBe('/o/12')
    expect(originLink('decision:4', 'x')?.to).toBe('/needs-you')
    expect(originLink('api:my key', 'x')).toBeNull()
    expect(originLink('import:workspaces/a.md#L3', 'x')).toBeNull()
    expect(originLink(null, 'x')).toBeNull()
  })
})

describe('Link cards: card numbers, #numbers and pasted links', () => {
  it('reads every form, dedupes, and reports what is not a card number', () => {
    expect(parseCardList('#902177, 902180\n https://ai.example.com/o/902181  #902177; nonsense')).toEqual({ ids: [902177, 902180, 902181], bad: ['nonsense'] })
    expect(parseCardList('   ')).toEqual({ ids: [], bad: [] })
  })
})

describe('Calm loop review (obj 902313)', () => {
  const NOW = new Date(2026, 11, 5, 12, 0).getTime() // Sat 5 Dec 2026, noon local
  const counts = { needs_you: 0, bots_handling: 0, working: 0, queued: 0, review: 0, done: 2, cancelled: 1, total: 3 }

  it('needs you is orange, ready for review violet, working on the accent', () => {
    expect(LOOP_CHIP.needs_you).toEqual({ tone: 'needs', label: 'Needs you' })
    expect(LOOP_CHIP.review).toEqual({ tone: 'review', label: 'Ready for review' })
    expect(LOOP_CHIP.working.tone).toBe('working')
    expect(LOOP_CHIP.closed).toEqual({ tone: 'ok', label: 'Done' })
    expect(CARD_GROUP_TONE.needs_you).toBe('needs')
    expect(CARD_GROUP_TONE.review).toBe('review')
  })

  it('timeline times read "Today · 9:41 AM", "Yesterday · …", a weekday, then a date', () => {
    expect(dayAndTime(new Date(2026, 11, 5, 9, 41).toISOString(), NOW)).toMatch(/^Today · 9:41/)
    expect(dayAndTime(new Date(2026, 11, 4, 16, 10).toISOString(), NOW)).toMatch(/^Yesterday · /)
    expect(dayAndTime(new Date(2026, 11, 2, 11, 2).toISOString(), NOW).startsWith(new Date(2026, 11, 2).toLocaleDateString([], { weekday: 'short' }))).toBe(true)
    expect(dayAndTime(null, NOW)).toBe('')
  })

  it('one summary line under the title, per state', () => {
    const base = { card_counts: counts, created_at: new Date(2026, 11, 3, 11, 0).toISOString(), completed_at: null, closed_at: null }
    expect(loopSummaryLine({ ...base, state: 'review', completed_at: new Date(2026, 11, 5, 9, 41).toISOString() }, 'Operation Kit', NOW))
      .toMatch(/^Operation Kit marked this loop complete at 9:41.* · 3 cards · started 2 days ago$/)
    expect(loopSummaryLine({ ...base, state: 'open' }, 'Operation Kit', NOW)).toBe('Owned by Operation Kit · 3 cards · started 2 days ago')
    expect(loopSummaryLine({ ...base, state: 'closed', closed_at: new Date(2026, 11, 4, 9, 0).toISOString() }, 'X', NOW)).toBe('Closed yesterday · 3 cards · started 2 days ago')
    expect(loopSummaryLine({ ...base, state: 'open', card_counts: { ...counts, total: 0 }, created_at: new Date(2026, 11, 5, 8, 0).toISOString() }, 'X', NOW)).toBe('Owned by X · no cards yet · started today')
  })
})
