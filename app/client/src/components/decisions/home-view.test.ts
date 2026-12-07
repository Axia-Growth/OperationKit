import { describe, it, expect } from 'vitest'
import { cardsText, decisionWhat, displayName, firstSentence, greeting, lastActionText, loopCardTotal, pickRouterBot, ROUTER_BOT_NAME, ROUTER_BOT_SLUG, summaryLine } from './home-view'
import { popupOptions } from './DecisionPopup'
import type { DecisionView } from '@operationkit/shared'

/* obj 902311 — the pure rules behind the Needs you home and its pop-up. */

describe('greeting', () => {
  it('morning before noon, afternoon before six, evening after', () => {
    expect(greeting(new Date(2026, 11, 5, 8, 0))).toBe('Good morning')
    expect(greeting(new Date(2026, 11, 5, 12, 0))).toBe('Good afternoon')
    expect(greeting(new Date(2026, 11, 5, 17, 59))).toBe('Good afternoon')
    expect(greeting(new Date(2026, 11, 5, 18, 0))).toBe('Good evening')
  })
  it('names the person with a capital letter', () => {
    expect(displayName('operator')).toBe('Operator')
    expect(displayName('')).toBe('')
  })
})

describe('summaryLine', () => {
  it('reads like the design: decisions, loops ready to close, running', () => {
    expect(summaryLine({ decisions: 3, ready: 2, running: 4, loopsOn: true })).toBe('3 decisions need you. 2 loops are ready to close. 4 are running.')
  })
  it('singular and zero forms', () => {
    expect(summaryLine({ decisions: 1, ready: 1, running: 1, loopsOn: true })).toBe('1 decision needs you. 1 loop is ready to close. 1 is running.')
    expect(summaryLine({ decisions: 0, ready: 0, running: 0, loopsOn: true })).toBe('No decisions need you. No loops are ready to close. None are running.')
  })
  it('with loops off it talks about decisions only', () => {
    expect(summaryLine({ decisions: 2, ready: 5, running: 5, loopsOn: false })).toBe('2 decisions need you.')
  })
})

describe('row text', () => {
  it('the one-line what is where things stand on one line, else the raw note', () => {
    expect(firstSentence('Raises Pro from $49 to $59 for new customers. Existing plans unchanged.')).toBe('Raises Pro from $49 to $59 for new customers.')
    expect(firstSentence('x'.repeat(200), 20)).toHaveLength(20)
    const b = (context: string) => ({ context, question: 'q', options: [], recommended: '', recommended_why: '' })
    expect(decisionWhat({ briefing: b('Draft is ready.\n214 recipients, sends at 9:30 AM.'), raw_note: null })).toBe('Draft is ready. 214 recipients, sends at 9:30 AM.')
    expect(decisionWhat({ briefing: b(''), raw_note: 'Want me to send it?' })).toBe('Want me to send it?')
    expect(decisionWhat({ briefing: b('y'.repeat(300)), raw_note: null })).toHaveLength(160)
  })
  it('loop meta: card total and the last action', () => {
    const counts = { needs_you: 1, bots_handling: 0, working: 2, queued: 0, review: 0, done: 3, cancelled: 1 }
    expect(loopCardTotal({ card_counts: { ...counts, total: 9 } })).toBe(9)
    expect(loopCardTotal({ card_counts: counts as typeof counts & { total: number } })).toBe(7)
    expect(cardsText(1)).toBe('1 card')
    expect(lastActionText({ latest_update: { id: 1, at: '', actor_type: 'bot', actor: 'x', kind: 'update', body: 'Opened PR #998. Waiting.' } })).toBe('last: Opened PR #998')
    expect(lastActionText({ latest_update: null })).toBeNull()
  })
})

describe('pickRouterBot', () => {
  it('finds the router bot by slug, then by name; none = null', () => {
    expect(pickRouterBot([{ slug: 'a', name: 'A' }, { slug: ROUTER_BOT_SLUG, name: 'CoS' }])?.slug).toBe(ROUTER_BOT_SLUG)
    expect(pickRouterBot([{ slug: 'cos-bot', name: ROUTER_BOT_NAME }])?.slug).toBe('cos-bot')
    expect(pickRouterBot([{ slug: 'cos-bot', name: `  ${ROUTER_BOT_NAME.toUpperCase()} ` }])?.slug).toBe('cos-bot')
    expect(pickRouterBot([{ slug: 'a', name: 'A' }])).toBeNull()
  })
})

describe('popupOptions', () => {
  const base = {
    id: 1, objective_id: 1, workspace: 'w', agent_slug: null, source: 'bot', state: 'open', incomplete: false, flags: [],
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null,
    thread: [], created_at: '', updated_at: '',
  } as unknown as DecisionView
  it('maps the briefing options with pros, cons and what happens next, and the recommendation', () => {
    const d = { ...base, briefing: { context: 'c', question: 'q', options: [{ key: 'A', label: 'Yes', pros: ['p'], cons: ['c'], next: 'n' }, { key: 'B', label: 'No', pros: [], cons: [], next: '' }], recommended: 'A', recommended_why: 'w' } }
    expect(popupOptions(d)).toEqual({ options: [{ key: 'A', label: 'Yes', pros: ['p'], cons: ['c'], next: 'n' }, { key: 'B', label: 'No', pros: [], cons: [], next: '' }], recommended: 'A' })
  })
  it('a legacy stop with no options still gets a real choice: go ahead (recommended) or not', () => {
    const d = { ...base, incomplete: true, flags: ['no_question', 'no_options'], briefing: { context: '', question: '', options: [], recommended: '', recommended_why: '' } }
    const v = popupOptions(d)
    expect(v.options.map(o => o.key)).toEqual(['approve', 'deny'])
    expect(v.recommended).toBe('approve')
  })
})
