import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { DecisionPopup, offersReopen, type QueueItem } from './DecisionPopup'
import { render, click, cleanup } from '../../test/render'

/* obj 902470 (audit F6) — the decision pop-up's auto-advance timer.
   After an answer the result shows for a moment, then the next decision slides
   in. Back during that moment must take the person to the list and STAY there:
   the pending timer may not fire onAdvance afterwards, and a timer left over from
   one decision may never fire on the next one. A failed "what comes next" keeps
   the result on screen with the error instead of pretending all is done. */

function decision(id: number): DecisionView {
  return {
    id,
    objective_id: 900 + id,
    workspace: 'ops',
    agent_slug: 'outreach',
    source: 'bot',
    state: 'open',
    incomplete: false,
    flags: [],
    briefing: {
      context: `Batch ${id} is drafted.`,
      question: `Send batch ${id} today?`,
      options: [
        { key: 'A', label: 'Send today', pros: ['Fast'], cons: ['No review'], next: 'I send it.' },
        { key: 'B', label: 'Hold a day', pros: ['Review'], cons: ['Slower'], next: 'I wait.' },
      ],
      recommended: 'A',
      recommended_why: 'It is ready.',
    },
    raw_note: null,
    chosen: null,
    decided_by: null,
    decided_at: null,
    decision_note: null,
    outcome: null,
    outcome_text: null,
    thread: [],
    created_at: '2026-11-15 10:00:00',
    updated_at: '2026-11-15 10:00:00',
  } as DecisionView
}

function item(id: number): QueueItem {
  return {
    decision: decision(id),
    card: { id: 900 + id, title: `Outreach ${id}`, status: 'review', workspace: 'ops', project: null, bot: 'outreach', bot_name: 'Outreach Bot' },
    urgency: 'blocking',
  } as QueueItem
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const m = String(url).match(/\/decisions\/(\d+)\/decide$/)
    if (m && init?.method === 'POST') {
      const d = decision(Number(m[1]))
      return json(200, { decision: { ...d, state: 'decided', chosen: 'A', outcome: 'sent' }, outcome: 'sent', outcome_text: 'You chose A.', can_reopen: false })
    }
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const button = (label: string | RegExp) =>
  [...document.querySelectorAll('button')].find(b => (typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''))) ?? null
const result = () => document.querySelector('[data-testid="stack-result"]')

/* Wait for the rendered outcome, not a tick count: `decide()` goes through a
   real fetch + Response.json() round trip (mocked, but still a genuine async
   chain), which a single `wait(0)` macrotask is not guaranteed to outlast on a
   loaded CI runner (same fix as AgentsPage.test.tsx, PR 1060, and
   AgentsSkillsTab.roster.test.tsx, PRs 1064/1083). Polls with real small
   waits so pending promises keep getting a chance to settle between checks. */
async function until(ok: () => boolean, max = 2000) {
  for (let i = 0; i < max; i++) {
    if (ok()) return
    await wait(0)
  }
}

function popup(props: { item: QueueItem | null; onBack?: () => void; onAdvance: (id: number) => void | Promise<void>; autoAdvanceMs?: number }) {
  return (
    <MemoryRouter>
      <DecisionPopup
        inline
        onBack={props.onBack}
        item={props.item}
        position={1}
        total={2}
        onClose={() => {}}
        onMove={() => {}}
        onAdvance={props.onAdvance}
        onDecisionChange={() => {}}
        autoAdvanceMs={props.autoAdvanceMs ?? 60}
      />
    </MemoryRouter>
  )
}

describe('DecisionPopup auto-advance (obj 902470)', () => {
  it('Back during the result moment goes to the list and the pending timer never fires', async () => {
    const onAdvance = vi.fn()
    const onBack = vi.fn()
    const r = await render(popup({ item: item(1), onBack, onAdvance }))
    await click(button('Approve recommended'))
    await until(() => result() !== null)
    expect(result()).not.toBeNull()
    await click(button('Back'))
    expect(onBack).toHaveBeenCalledTimes(1)
    // The parent takes the decision away (back on the list).
    await r.rerender(popup({ item: null, onBack, onAdvance }))
    await wait(150)
    expect(onAdvance).not.toHaveBeenCalled()
  }, 15000)

  it('a timer left from one decision never fires on the next one', async () => {
    const onAdvance = vi.fn()
    const r = await render(popup({ item: item(1), onBack: () => {}, onAdvance }))
    await click(button('Approve recommended'))
    await until(() => result() !== null)
    expect(result()).not.toBeNull()
    // A different decision arrives before the timer ran out (e.g. the stepper).
    await r.rerender(popup({ item: item(2), onBack: () => {}, onAdvance }))
    await wait(150)
    expect(onAdvance).not.toHaveBeenCalled()
  }, 15000)

  it('when finding the next decision fails, the result stays on screen with the error', async () => {
    const onAdvance = vi.fn(async () => { throw new Error('Could not check for the next decision.') })
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => result() !== null)
    // The auto-advance timer (autoAdvanceMs=60) fires on its own and calls onAdvance.
    await until(() => onAdvance.mock.calls.length > 0)
    await until(() => document.querySelector('[role="alert"]') !== null)
    expect(onAdvance).toHaveBeenCalledWith(1)
    expect(result()).not.toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not check for the next decision.')
    expect(document.body.textContent).not.toContain('Moving on in a moment')
  }, 15000)
})

/* obj 902869 — the admin answered decision #492 on a High Agency wake card that
   was already done. The answer was delivered to the bot ("no reopen needed"),
   yet the pop-up held it on screen as "1 of 7" with "Reopen and apply" /
   "Leave it closed", because the server said can_reopen and the pop-up never
   moves on by itself while a reopen is offered. A delivered answer is finished
   for the person: no reopen prompt, and the pop-up moves on. */
describe('DecisionPopup — an answer delivered to the owner bot (obj 902869)', () => {
  const DELIVERED = 'You chose A: Send today. Card #901 is already finished, so your answer went straight to Outreach Bot: it is in Outreach Bot\'s chat, and Outreach Bot acts on it in its next session (no reopen needed).'
  const deliveredFetch = (canReopen: boolean) => vi.fn(async (url: string, init?: RequestInit) => {
    const m = String(url).match(/\/decisions\/(\d+)\/decide$/)
    if (m && init?.method === 'POST') {
      const d = decision(Number(m[1]))
      return json(200, { decision: { ...d, state: 'decided', chosen: 'A', outcome: 'delivered', outcome_text: DELIVERED, delivered_to: 'outreach', can_reopen: canReopen }, outcome: 'delivered', outcome_text: DELIVERED, can_reopen: canReopen })
    }
    return json(404, { error: 'not mocked' })
  })
  const closedItem = (id: number): QueueItem => ({ ...item(id), card: { ...item(id).card!, status: 'done', closed: true, answer_to: 'Outreach Bot' } }) as QueueItem

  it('offersReopen: only an answer where nothing was sent (card_done) offers a reopen', () => {
    expect(offersReopen('card_done', true, 'A')).toBe(true)
    expect(offersReopen('card_done', true, 'deny')).toBe(false)
    expect(offersReopen('card_done', false, 'A')).toBe(false)
    expect(offersReopen('delivered', true, 'A')).toBe(false)
    expect(offersReopen('delivered', false, 'A')).toBe(false)
    expect(offersReopen('sent', true, 'A')).toBe(false)
  })

  for (const canReopen of [false, true]) {
    it(`never shows "Reopen and apply" or "Leave it closed", and moves on by itself (server can_reopen = ${canReopen})`, async () => {
      vi.stubGlobal('fetch', deliveredFetch(canReopen))
      const onAdvance = vi.fn()
      await render(popup({ item: closedItem(1), onBack: () => {}, onAdvance, autoAdvanceMs: 40 }))
      await click(button('Approve recommended'))
      await until(() => result() !== null)
      expect(result()!.getAttribute('data-outcome')).toBe('delivered')
      expect(result()!.textContent).toContain('no reopen needed')
      expect(button('Reopen and apply')).toBeNull()
      expect(button('Leave it closed')).toBeNull()
      expect([...document.querySelectorAll('button')].map(b => b.textContent?.trim()).filter(t => /reopen|leave it closed/i.test(t ?? ''))).toEqual([])
      // It is no longer one of the decisions waiting: no "1 of 2".
      expect(document.querySelector('[data-testid="stack-position"]')!.textContent).toBe('Answered')
      expect(document.querySelector('[data-testid="decision-popup"]')!.getAttribute('aria-label')).toBe('Decision answered')
      await until(() => onAdvance.mock.calls.length > 0)
      expect(onAdvance).toHaveBeenCalledWith(1)
    }, 15000)
  }

  it('an OPEN decision on a closed card says the card is closed and where the answer goes', async () => {
    await render(popup({ item: closedItem(1), onAdvance: () => {} }))
    const line = document.querySelector('[data-testid="stack-card-closed"]')
    expect(line?.textContent).toBe('Card closed. Still waiting on your answer; it goes to Outreach Bot.')
    expect(button('Reopen and apply')).toBeNull()
    expect(button('Approve recommended')).not.toBeNull()
  })

  it('a decision on a card that is still open has no closed-card line', async () => {
    await render(popup({ item: item(1), onAdvance: () => {} }))
    expect(document.querySelector('[data-testid="stack-card-closed"]')).toBeNull()
  })
})

/* obj 902848 (L-27 B2) — the pop-up carries the card's verification strip, so
   the person can check the PR, its checks, the AI review and ARTIFACT.md before
   answering, without opening the card. A decision about a loop as a whole (no
   card) has nothing to verify and shows no strip. */
describe('DecisionPopup — the verification strip (obj 902848)', () => {
  const verification = (id: number) => ({ objective_id: id, status: 'review', prs: [{ number: 77, url: 'https://github.com/acme/app/pull/77', repo: 'acme/app', title: 'The work', state: 'open', checks: { state: 'failed', failed: ['gate'], pending: [], merge_state: 'BLOCKED', checked_at: '2026-12-11T06:00:00Z' } }], review: { verdict: 'fail', findings: '[FAIL] The export button does nothing.', findings_truncated: false, pending: false, iteration: 1, head_sha: null }, artifact: { exists: true, preview: '# Delivered', truncated: false, size: 11, modified_at: null } })

  it('shows the card\'s PR, checks, AI review and ARTIFACT.md, compact first and expandable', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(String(url))
      const m = String(url).match(/\/objectives\/(\d+)\/verification$/)
      return m ? json(200, verification(Number(m[1]))) : json(404, { error: 'not mocked' })
    }))
    await render(popup({ item: item(1), onAdvance: () => {} }))
    await until(() => !!document.querySelector('[data-testid="verification-strip"]'))
    const strip = document.querySelector('[data-testid="decision-popup"] [data-testid="verification-strip"]')!
    expect(strip.getAttribute('data-objective-id')).toBe('901')
    expect(asked.filter(u => u.includes('/verification'))).toEqual(['/api/objectives/901/verification'])
    expect([...strip.querySelectorAll('[data-chip]')].map(c => c.textContent)).toEqual(['PR 77 open, not merged', '1 check failed', 'AI review failed', 'ARTIFACT.md'])
    expect(strip.querySelector('[data-testid="verification-details"]')).toBeNull()
    await click(strip.querySelector('[data-testid="verification-toggle"]'))
    expect(strip.querySelector('[data-testid="verification-findings"]')!.textContent).toBe('[FAIL] The export button does nothing.')
    expect(strip.querySelector('[data-testid="verification-pr"]')!.textContent).toContain('Failed: gate')
    // It only shows: the pop-up's own answer buttons are still the only actions that decide.
    expect(button('Approve recommended')).not.toBeNull()
  })

  it('a decision with no card shows no strip and asks for none', async () => {
    const fetchMock = vi.fn(async () => json(404, { error: 'not mocked' }))
    vi.stubGlobal('fetch', fetchMock)
    const loopOnly = { ...item(2), card: null, decision: { ...decision(2), objective_id: null, loop_id: 5 } } as unknown as QueueItem
    await render(popup({ item: loopOnly, onAdvance: () => {} }))
    await wait(0)
    expect(document.querySelector('[data-testid="verification-strip"]')).toBeNull()
    expect(fetchMock.mock.calls.some(c => String((c as unknown[])[0]).includes('/verification'))).toBe(false)
  })
})
