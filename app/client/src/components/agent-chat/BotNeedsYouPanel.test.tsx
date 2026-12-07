// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, click, render } from '../../test/render'

/* obj 902452 — the bot header's "N needs you" chip opens what the bot needs,
   answerable in place: each decision with its question and a button per
   option (never a list of "Open card" links). A card that waits on something
   that is not a decision (blocked) is one row naming the reason. */

const decision = {
  id: 55, objective_id: 9001, loop_id: null, workspace: 'operationkit', agent_slug: 'operation-kit-dev', source: 'bot', state: 'open',
  incomplete: false, flags: [], raw_note: null, chosen: null, thread: [], created_at: '2026-12-06 09:00:00', updated_at: '2026-12-06 09:00:00',
  briefing: {
    context: 'The importer can run nightly or live.',
    question: 'Nightly batch or live sync?',
    options: [
      { key: 'A', label: 'Nightly batch', pros: [], cons: [], next: 'I build the batch.' },
      { key: 'B', label: 'Live sync', pros: [], cons: [], next: 'I build the webhook.' },
    ],
    recommended: 'A', recommended_why: 'Cheaper.',
  },
}
const workCard = (over: Record<string, unknown>) => ({
  title: 'x', status: 'working', workspace: 'operationkit', group: 'running', pr_url: null, spent_usd: 0, ceiling_usd: null,
  ceiling_source: null, ceiling_is_default: false, needs_you: [], decision_ids: [], is_wake: false, updated_at: '2026-12-06 09:00:00', ...over,
})
const view = {
  state: 'waiting', line: 'Waiting on you', owner_token: 'bot:operation-kit-dev', workspaces: ['operationkit'],
  groups: {
    running: [
      workCard({ id: 9001, title: 'Importer', needs_you: ['decision'], decision_ids: [55] }),
      workCard({ id: 9002, title: 'Billing export', needs_you: ['blocker'] }),
      workCard({ id: 9003, title: 'Quiet card' }),
    ],
    review: [], queued: [], done: [],
  },
}
const posts: Array<{ url: string; body: unknown }> = []
vi.mock('../../lib/api', () => ({
  api: {
    get: (url: string) => Promise.resolve(url === '/decisions/55' ? { decision } : url.endsWith('/work') ? view : {}),
    post: (url: string, body: unknown) => {
      posts.push({ url, body })
      return Promise.resolve({ decision: { ...decision, state: 'decided', chosen: 'A' }, outcome: 'sent', outcome_text: 'Sent.', can_reopen: false })
    },
  },
  ApiError: class ApiError extends Error {},
}))

const { BotNeedsYouPanel, needsYouCards } = await import('./BotNeedsYouPanel')
const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)) })

afterEach(async () => {
  await cleanup()
  posts.length = 0
})

describe('BotNeedsYouPanel (obj 902452)', () => {
  it('needsYouCards keeps only cards that need the person', () => {
    expect(needsYouCards(view as never).map(c => c.id)).toEqual([9001, 9002])
    expect(needsYouCards(null)).toEqual([])
  })

  it('shows each decision inline with its buttons, and other asks as one row with the reason', async () => {
    const onChanged = vi.fn()
    await render(<MemoryRouter><BotNeedsYouPanel slug="operation-kit-dev" botName="Operation Kit Dev" onChanged={onChanged} /></MemoryRouter>)
    await settle()
    const panel = document.querySelector<HTMLElement>('[data-testid="bot-needs-you-panel"]')!
    const inline = panel.querySelector<HTMLElement>('[data-testid="inline-decision"]')!
    expect(inline.querySelector('[data-testid="inline-decision-label"]')!.textContent).toContain('#9001')
    expect(inline.querySelector('[data-testid="inline-decision-question"]')!.textContent).toBe('Nightly batch or live sync?')
    expect([...inline.querySelectorAll('[data-testid="inline-decision-option"]')].map(b => b.getAttribute('data-key'))).toEqual(['A', 'B'])
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-testid="bot-needs-you-card"]')]
    expect(rows.map(r => r.dataset.card)).toEqual(['9002'])
    expect(rows[0].textContent).toContain('Blocked')

    await click(inline.querySelector('[data-testid="inline-decision-option"][data-key="A"]'))
    await settle()
    expect(posts).toEqual([{ url: '/decisions/55/decide', body: { choice: 'A' } }])
    expect(panel.querySelector('[data-testid="inline-decision"]')).toBeNull()
    expect(onChanged).toHaveBeenCalled()
  })
})
