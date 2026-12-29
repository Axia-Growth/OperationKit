import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { DecisionPopup, readDecisionDraft, type QueueItem } from './DecisionPopup'
import { DecisionCard } from '../ui'
import { SESSION_EXPIRED_MESSAGE, OFFLINE_MESSAGE, __resetSessionExpiryForTests } from '../../lib/sessionExpiry'
import { render, click, cleanup } from '../../test/render'

/* obj 904809 — "Approve recommended" with an expired Cloudflare Access session
   showed a raw "Failed to fetch" BELOW the pinned buttons, where nobody saw it.
   Now the error sits on top of the pinned action bar, says the sign-in expired
   with a Refresh button, and keeps the person's choice and note for after it. */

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

let mode: 'expired' | 'offline' = 'expired'

beforeEach(() => {
  __resetSessionExpiryForTests()
  sessionStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (/\/decide$/.test(String(url))) {
      if (init?.method === 'HEAD') {
        if (mode === 'offline') throw new TypeError('Failed to fetch')
        return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() } as unknown as Response
      }
      throw new TypeError('Failed to fetch')
    }
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null
async function until(ok: () => boolean, max = 2000) {
  for (let i = 0; i < max; i++) {
    if (ok()) return
    await wait(0)
  }
}

function popup(it: QueueItem) {
  return (
    <MemoryRouter>
      <DecisionPopup inline onBack={() => {}} item={it} position={1} total={7} onClose={() => {}} onMove={() => {}} onAdvance={() => {}} onDecisionChange={() => {}} />
    </MemoryRouter>
  )
}

/** True when `a` comes before `b` in document order. */
const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

describe('DecisionPopup: an answer that fails (obj 904809)', () => {
  it('an expired session shows the sign-in prompt above the pinned buttons, with Refresh, and keeps the choice and note', async () => {
    mode = 'expired'
    await render(popup(item(2144)))
    const note = document.querySelector('textarea')!
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      set.call(note, 'Ship it after lunch')
      note.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button(document, 'Approve recommended'))
    await until(() => document.querySelector('[data-testid=popup-error]') !== null)
    const alert = document.querySelector('[data-testid=popup-error]')!
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain(SESSION_EXPIRED_MESSAGE)
    expect(document.body.textContent).not.toMatch(/failed to fetch/i)
    expect(button(alert, 'Refresh and sign in')).not.toBeNull()

    // Inside the pinned action bar, and before the buttons.
    const bar = document.querySelector('[data-testid=decision-actions]')!
    expect(bar.className).toMatch(/\bsticky\b/)
    expect(bar.contains(alert)).toBe(true)
    expect(before(alert, button(bar, 'Approve recommended')!)).toBe(true)
    // Not below the buttons with the other ways to answer.
    expect(document.querySelector('[data-testid=popup-more]')!.parentElement!.contains(alert)).toBe(false)

    // The decision stays open and the person's answer survives the refresh.
    expect(document.querySelector('[data-testid=stack-result]')).toBeNull()
    expect(readDecisionDraft(2144)).toEqual({ choice: 'A', note: 'Ship it after lunch' })
  }, 15000)

  it('after the refresh the same decision comes back with the choice and note filled in', async () => {
    sessionStorage.setItem('cc-decision-draft-2144', JSON.stringify({ choice: 'B', note: 'Wait for Monday' }))
    await render(popup(item(2144)))
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Wait for Monday')
    const checked = document.querySelector('input[type=radio]:checked') as HTMLInputElement
    expect(checked.value).toBe('B')
  })

  it('offline says the server could not be reached, with no sign-in button and no raw text', async () => {
    mode = 'offline'
    await render(popup(item(5)))
    await click(button(document, 'Approve recommended'))
    await until(() => document.querySelector('[data-testid=popup-error]') !== null)
    const alert = document.querySelector('[data-testid=popup-error]')!
    expect(alert.textContent).toContain(OFFLINE_MESSAGE)
    expect(alert.textContent).not.toMatch(/failed to fetch/i)
    expect(button(alert, 'Refresh and sign in')).toBeNull()
    expect(readDecisionDraft(5)).toBeNull()
  }, 15000)
})

describe('DecisionCard actionsError', () => {
  it('renders on top of the pinned action bar, above the buttons and above the secondary row', async () => {
    const { container } = await render(
      <DecisionCard
        question="Ship?"
        needs="A yes or no"
        options={[{ key: 'A', label: 'Yes' }, { key: 'B', label: 'No' }]}
        recommended="A"
        note=""
        onNoteChange={() => {}}
        onDecide={() => {}}
        stickyActions
        actionsError={<p role="alert" data-testid="err">Nope</p>}
        secondaryActions={<div data-testid="secondary">more</div>}
      />,
    )
    const bar = container.querySelector('[data-testid=decision-actions]')!
    const err = container.querySelector('[data-testid=err]')!
    expect(bar.className).toMatch(/\bsticky\b/)
    expect(bar.firstElementChild).toBe(err)
    expect(before(err, button(bar, 'Approve recommended')!)).toBe(true)
    expect(before(err, container.querySelector('[data-testid=secondary]')!)).toBe(true)
  })
})
