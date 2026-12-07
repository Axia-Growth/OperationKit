import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { DecisionPopup, type QueueItem } from './DecisionPopup'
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
