import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { useState } from 'react'
import { DecisionPopup, answerToast, keepsResultOnScreen, offersReopen, type QueueItem } from './DecisionPopup'
import { TOAST_TITLE_MAX } from './answerToastText'
import { toast } from '../ui/Toaster'
import { render, click, cleanup } from '../../test/render'

/* obj 904848 — no "Moving on in a moment…" screen. After an answer the
   bottom-right toast names the decision and the next one opens at once (or the
   pop-up closes after the last). Only waiting on access and Reopen and apply
   keep the result card, because their button is the next step. A failed "what
   comes next" (obj 902470) keeps the result on screen with the error instead of
   pretending all is done. */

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
  vi.restoreAllMocks()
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

function popup(props: { item: QueueItem | null; onBack?: () => void; onAdvance: (id: number) => void | Promise<void> }) {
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
      />
    </MemoryRouter>
  )
}

/** A parent like Needs you: answering drops the decision and shows the next (or nothing). */
function Stack({ ids, onAdvance }: { ids: number[]; onAdvance?: (id: number) => void }) {
  const [left, setLeft] = useState(ids)
  const current = left.length ? item(left[0]) : null
  return (
    <MemoryRouter>
      <p data-testid="stack-left">{left.length}</p>
      <DecisionPopup
        inline
        item={current}
        position={1}
        total={left.length}
        onClose={() => {}}
        onMove={() => {}}
        onAdvance={id => {
          onAdvance?.(id)
          setLeft(l => l.filter(x => x !== id))
        }}
        onDecisionChange={() => {}}
      />
    </MemoryRouter>
  )
}

const shownId = () => Number(document.querySelector('[data-testid="decision-popup"]')?.getAttribute('data-decision-id') ?? NaN)

function decideReplies(reply: (id: number) => { status?: number; body: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const m = String(url).match(/\/decisions\/(\d+)\/decide$/)
    if (m && init?.method === 'POST') {
      const r = reply(Number(m[1]))
      return json(r.status ?? 200, r.body)
    }
    return json(404, { error: 'not mocked' })
  }))
}

describe('DecisionPopup — straight to the next decision, confirmed by a toast (obj 904848)', () => {
  it('answering opens the next decision at once: no interstitial, a toast names the answered decision', async () => {
    const success = vi.spyOn(toast, 'success')
    const onAdvance = vi.fn()
    await render(<Stack ids={[1, 2]} onAdvance={onAdvance} />)
    expect(shownId()).toBe(1)
    await click(button('Approve recommended'))
    await until(() => shownId() === 2 && success.mock.calls.length > 0)
    expect(shownId()).toBe(2)
    expect(onAdvance).toHaveBeenCalledWith(1)
    // No result card in between, and no "Moving on in a moment…".
    expect(result()).toBeNull()
    expect(document.body.textContent).not.toContain('Moving on in a moment')
    expect(success).toHaveBeenCalledTimes(1)
    expect(success).toHaveBeenCalledWith('Answered: Send today')
    // The next decision is ready to answer, not locked.
    expect(button('Approve recommended')?.disabled).toBe(false)
  }, 15000)

  it('the last answer closes the pop-up cleanly', async () => {
    const success = vi.spyOn(toast, 'success')
    await render(<Stack ids={[1]} />)
    await click(button('Approve recommended'))
    await until(() => document.querySelector('[data-testid="decision-popup"]') === null && success.mock.calls.length > 0)
    expect(document.querySelector('[data-testid="decision-popup"]')).toBeNull()
    expect(document.querySelector('[data-testid="stack-left"]')!.textContent).toBe('0')
    expect(result()).toBeNull()
    expect(success).toHaveBeenCalledWith('Answered: Send today')
  }, 15000)

  it('when finding the next decision fails, the result stays on screen with the error', async () => {
    const onAdvance = vi.fn(async () => { throw new Error('Could not check for the next decision.') })
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => document.querySelector('[role="alert"]') !== null)
    expect(onAdvance).toHaveBeenCalledWith(1)
    expect(result()).not.toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not check for the next decision.')
    expect(document.body.textContent).not.toContain('Moving on in a moment')
    // Next (here: Next decision) tries again.
    expect(button('Next decision')).not.toBeNull()
  }, 15000)

  it('"waiting on access" keeps the confirmation on screen with its next step, and does not move on', async () => {
    const success = vi.spyOn(toast, 'success')
    decideReplies(id => ({ body: { decision: { ...decision(id), state: 'decided', chosen: 'A', outcome: 'waiting_access' }, outcome: 'waiting_access', outcome_text: 'You chose A. It starts once Gmail read is connected.', can_reopen: false } }))
    const onAdvance = vi.fn()
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => result() !== null)
    expect(result()!.getAttribute('data-outcome')).toBe('waiting_access')
    expect(result()!.textContent).toContain('It starts once Gmail read is connected.')
    await wait(50)
    expect(onAdvance).not.toHaveBeenCalled()
    expect(success).not.toHaveBeenCalled()
    // The person moves on when ready.
    await click(button('Next decision'))
    await until(() => onAdvance.mock.calls.length > 0)
    expect(onAdvance).toHaveBeenCalledWith(1)
  }, 15000)

  it('"Reopen and apply" keeps the confirmation on screen with its button, and does not move on', async () => {
    const success = vi.spyOn(toast, 'success')
    decideReplies(id => ({ body: { decision: { ...decision(id), state: 'decided', chosen: 'A', outcome: 'card_done' }, outcome: 'card_done', outcome_text: 'Card #901 is already done, so nothing was sent yet.', can_reopen: true } }))
    const onAdvance = vi.fn()
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => result() !== null)
    expect(result()!.getAttribute('data-outcome')).toBe('card_done')
    expect(button('Reopen and apply')).not.toBeNull()
    expect(button('Leave it closed')).not.toBeNull()
    await wait(50)
    expect(onAdvance).not.toHaveBeenCalled()
    expect(success).not.toHaveBeenCalled()
  }, 15000)

  it('an ask that went stale moves on with a warning toast', async () => {
    const warning = vi.spyOn(toast, 'warning')
    decideReplies(id => ({ status: 409, body: { error: 'This decision is no longer needed (card finished), so nothing was sent.', code: 'decision_stale', decision: { ...decision(id), state: 'withdrawn' } } }))
    const onAdvance = vi.fn()
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => warning.mock.calls.length > 0)
    expect(onAdvance).toHaveBeenCalledWith(1)
    expect(result()).toBeNull()
    expect(warning).toHaveBeenCalledWith('Not sent: no longer needed')
  }, 15000)

  it('keepsResultOnScreen', () => {
    expect(keepsResultOnScreen({ outcome: 'waiting_access', canReopen: false })).toBe(true)
    expect(keepsResultOnScreen({ outcome: 'card_done', canReopen: true })).toBe(true)
    expect(keepsResultOnScreen({ outcome: 'card_done', canReopen: false })).toBe(false)
    expect(keepsResultOnScreen({ outcome: 'sent', canReopen: false })).toBe(false)
    expect(keepsResultOnScreen({ outcome: 'delivered', canReopen: false })).toBe(false)
  })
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
    it(`never shows "Reopen and apply" or "Leave it closed", and moves on at once (server can_reopen = ${canReopen})`, async () => {
      vi.stubGlobal('fetch', deliveredFetch(canReopen))
      const success = vi.spyOn(toast, 'success')
      const onAdvance = vi.fn()
      await render(popup({ item: closedItem(1), onBack: () => {}, onAdvance }))
      await click(button('Approve recommended'))
      await until(() => success.mock.calls.length > 0)
      expect(onAdvance).toHaveBeenCalledWith(1)
      expect(result()).toBeNull()
      expect(button('Reopen and apply')).toBeNull()
      expect(button('Leave it closed')).toBeNull()
      expect(success).toHaveBeenCalledWith('Answered: Send today')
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

/* obj 904886 — Operator: "it shows answered bottom right before it fully loads as
   accepted on the decision card... And notification should be smaller it
   doesnt have to show the full decision." The toast waits until the answer is
   accepted AND the pop-up has moved on, and it is one short line naming the
   chosen option: never the question, never the outcome prose. */
describe('DecisionPopup — the answered toast comes after the move, and is short (obj 904886)', () => {
  const LONG_OUTCOME = "You chose A: Merge it. A merge runs only from a message you type in Operation Kit Dev's chat, so your answer went there and card #904834 was not restarted. Type merge in Operation Kit Dev's chat to run it. Nothing has run yet."

  it('no toast while the next decision is still loading; the toast comes once onAdvance has resolved', async () => {
    const success = vi.spyOn(toast, 'success')
    let release!: () => void
    const onAdvance = vi.fn(() => new Promise<void>(r => { release = r }))
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => onAdvance.mock.calls.length > 0)
    // The answer is accepted, but the pop-up has not moved on yet: no toast.
    await wait(300)
    expect(success).not.toHaveBeenCalled()
    await act(async () => { release() })
    await until(() => success.mock.calls.length > 0)
    expect(success).toHaveBeenCalledTimes(1)
    expect(success).toHaveBeenCalledWith('Answered: Send today')
  }, 15000)

  it('no success toast when moving on fails: the result card stays with the error', async () => {
    const success = vi.spyOn(toast, 'success')
    const error = vi.spyOn(toast, 'error')
    const onAdvance = vi.fn(async () => { throw new Error('Could not check for the next decision.') })
    await render(popup({ item: item(1), onAdvance }))
    await click(button('Approve recommended'))
    await until(() => document.querySelector('[role="alert"]') !== null)
    await wait(300)
    expect(result()).not.toBeNull()
    expect(success).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  }, 15000)

  it('the toast is the short form: no decision question, no outcome text', async () => {
    const success = vi.spyOn(toast, 'success')
    decideReplies(id => ({ body: { decision: { ...decision(id), state: 'decided', chosen: 'A', outcome: 'to_chat' }, outcome: 'to_chat', outcome_text: LONG_OUTCOME, can_reopen: false } }))
    await render(<Stack ids={[1, 2]} />)
    await click(button('Approve recommended'))
    await until(() => success.mock.calls.length > 0)
    expect(success.mock.calls).toEqual([['Answered: Send today']])
    const [title] = success.mock.calls[0] as [string]
    expect(title).not.toContain('Send batch 1 today?')
    expect(title).not.toContain('Merge it.')
    expect(title.length).toBeLessThanOrEqual(TOAST_TITLE_MAX)
  }, 15000)

  it('answerToast: short lines for every outcome, cut cleanly', () => {
    const d = decision(1)
    expect(answerToast({ outcome: 'sent', chosen: 'A' }, d)).toEqual({ kind: 'success', title: 'Answered: Send today' })
    expect(answerToast({ outcome: 'sent', chosen: 'own' }, d)).toEqual({ kind: 'success', title: 'Answered: your own words' })
    expect(answerToast({ outcome: 'sent', chosen: 'deny' }, d)).toEqual({ kind: 'success', title: 'Answered: None of these' })
    expect(answerToast({ outcome: 'stale', chosen: null }, d)).toEqual({ kind: 'warning', title: 'Not sent: no longer needed' })
    for (const outcome of ['failed', 'deploy_refused', 'merge_refused'] as const) {
      expect(answerToast({ outcome, chosen: 'B' }, d)).toEqual({ kind: 'error', title: 'Not applied: Hold a day' })
    }
    const long = { ...d, briefing: { ...d.briefing, options: [{ ...d.briefing.options[0], label: 'Merge it and then also deploy it to every server we run tonight' }, d.briefing.options[1]] } } as DecisionView
    const t = answerToast({ outcome: 'sent', chosen: 'A' }, long).title
    expect(t.length).toBeLessThanOrEqual(TOAST_TITLE_MAX)
    expect(t.endsWith('…')).toBe(true)
    expect(t.startsWith('Answered: Merge it')).toBe(true)
    // A legacy ask with no briefing: the pop-up's own option names.
    const bare = { ...d, briefing: { context: '', question: '', options: [], recommended: '', recommended_why: '' }, raw_note: 'Go?' } as unknown as DecisionView
    expect(answerToast({ outcome: 'sent', chosen: 'approve' }, bare).title).toBe('Answered: Go ahead as proposed')
  })
})
