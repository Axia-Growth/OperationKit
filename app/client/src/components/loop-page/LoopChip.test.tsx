import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { render, cleanup } from '../../test/render'
import { CardLoopChip, LoopChip } from './LoopChip'
import { loadCardLoop, resetCardLoopsForTest } from './cardLoops'
import { NeedsYouPage } from '../decisions/NeedsYouPage'
import { ChatDecision } from '../decisions/ChatDecision'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, logout: () => {} }),
}))

/* obj 902223 — loop chips (design §7, §9.5): "Part of loop L-12" on a card
   (one batched read for every chip on the page; nothing while loops are off),
   and "Loop L-12" on a decision in the Needs You stack and the decision log. */

type Req = { url: string; method: string }
let requests: Req[] = []
let reply: (r: Req) => Response

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const LOOP = { id: 12, ref: 'L-12', title: 'Knowledge base update', state: 'open', display_status: 'working', status_label: 'Working' }

beforeEach(() => {
  requests = []
  resetCardLoopsForTest()
  reply = r => {
    if (r.url.includes('/loops/status')) return json(200, { enabled: true })
    if (r.url.includes('/loops/by-card')) return json(200, { cards: { 902177: LOOP } })
    return json(404, { error: 'not mocked' })
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET' }
    requests.push(r)
    return reply(r)
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const byCard = () => requests.filter(r => r.url.includes('/loops/by-card'))
const status = () => requests.filter(r => r.url.includes('/loops/status'))

describe('the card chip', () => {
  it('asks once for every chip on the page and links to the loop', async () => {
    const { container } = await render(
      <MemoryRouter>
        <CardLoopChip cardId={902177} />
        <CardLoopChip cardId={902178} />
        <CardLoopChip cardId={902177} />
      </MemoryRouter>,
    )
    await wait(60)
    expect(byCard()).toHaveLength(1)
    expect(byCard()[0].url).toContain('ids=902177,902178')
    const chips = container.querySelectorAll('[data-testid="card-loop-chip"]')
    expect(chips).toHaveLength(2)
    expect(chips[0].getAttribute('href')).toBe('/loops/12')
    expect(chips[0].textContent).toContain('Part of loop L-12')
    expect(chips[0].textContent).toContain('Knowledge base update')
    // Cached: a second ask does not go to the server again.
    await act(async () => { await loadCardLoop(902177) })
    expect(byCard()).toHaveLength(1)
    // The status probe went first, once.
    expect(status()).toHaveLength(1)
    expect(requests.findIndex(r => r.url.includes('/loops/status'))).toBeLessThan(requests.findIndex(r => r.url.includes('/loops/by-card')))
  })

  it('while loops are off it asks only the status probe: no by-card request, so no 403 (obj 902255)', async () => {
    reply = r => {
      if (r.url.includes('/loops/status')) return json(200, { enabled: false })
      return json(403, { error: 'Loops are switched off', code: 'loops_disabled' })
    }
    const { container } = await render(
      <MemoryRouter>
        <CardLoopChip cardId={902177} />
        <CardLoopChip cardId={902178} />
      </MemoryRouter>,
    )
    await wait(60)
    expect(container.querySelector('[data-testid="card-loop-chip"]')).toBeNull()
    expect(await loadCardLoop(5)).toBeNull()
    expect(byCard()).toHaveLength(0)
    expect(status()).toHaveLength(1)
    expect(requests.every(r => r.url.includes('/loops/status'))).toBe(true)
  })

  it('an unreadable status answer counts as off: still no by-card request', async () => {
    reply = r => (r.url.includes('/loops/status') ? json(500, { error: 'boom' }) : json(200, { cards: { 902177: LOOP } }))
    const { container } = await render(<MemoryRouter><CardLoopChip cardId={902177} /></MemoryRouter>)
    await wait(60)
    expect(container.querySelector('[data-testid="card-loop-chip"]')).toBeNull()
    expect(byCard()).toHaveLength(0)
  })

  it('loops switched off after the probe: a by-card 403 quiets the loader for a while', async () => {
    reply = r => (r.url.includes('/loops/status') ? json(200, { enabled: true }) : json(403, { error: 'Loops are switched off', code: 'loops_disabled' }))
    const { container } = await render(<MemoryRouter><CardLoopChip cardId={902177} /></MemoryRouter>)
    await wait(60)
    expect(container.querySelector('[data-testid="card-loop-chip"]')).toBeNull()
    expect(await loadCardLoop(5)).toBeNull()
    expect(byCard()).toHaveLength(1)
  })

  it('the plain chip names the loop and colours its dot by status', async () => {
    const { container } = await render(<MemoryRouter><LoopChip id={7} title="Email setup" status="stuck" /></MemoryRouter>)
    const chip = container.querySelector('[data-testid="loop-chip"]')!
    expect(chip.getAttribute('href')).toBe('/loops/7')
    expect(chip.textContent).toBe('Loop L-7:Email setup')
    expect(chip.querySelector('.bg-danger')).toBeTruthy()
  })
})

function decision(id: number, over: Partial<DecisionView> = {}): DecisionView {
  return {
    id, objective_id: null, loop_id: 12, workspace: 'operationkit', agent_slug: 'operation-kit-dev', source: 'bot', state: 'open', incomplete: false, flags: [],
    briefing: {
      context: 'Old notes exist.', question: 'Also migrate the old notes?',
      options: [
        { key: 'A', label: 'Yes', pros: ['One place'], cons: ['Slower'], next: 'I file a card.' },
        { key: 'B', label: 'No', pros: ['Faster'], cons: ['Two places'], next: 'I close it out.' },
      ],
      recommended: 'A', recommended_why: 'One memory.',
    },
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
    created_at: '2026-12-04 10:00:00', updated_at: '2026-12-04 10:00:00', ...over,
  } as DecisionView
}

describe('decisions name their loop', () => {
  const loop = { id: 12, title: 'Knowledge base update', state: 'open', workspace: 'operationkit', owner_bot: 'operation-kit-dev', owner_bot_name: 'Operation Kit Dev' }

  // obj 902311: the home row names the loop; the pop-up Review opens carries the chip.
  it('Needs you ties each decision to its loop: the row names it and the pop-up has the Loop chip (card or loop-only)', async () => {
    // Server order: blocking first.
    let items: unknown[] = [
      { decision: decision(2, { objective_id: 902180 }), card: { id: 902180, title: 'Event-log store', status: 'review', workspace: 'operationkit', project: null, bot: 'operation-kit-dev' }, loop, urgency: 'blocking' },
      { decision: decision(1), card: null, loop, urgency: 'running' },
    ]
    reply = r => {
      if (r.url.endsWith('/decisions/queue')) return json(200, { items, count: 2, cleared: 0 })
      if (r.url.endsWith('/decisions/queue/count')) return json(200, { count: 2 })
      return json(404, { error: 'not mocked' })
    }
    const { container } = await render(<MemoryRouter><NeedsYouPage autoAdvanceMs={20} pollMs={60_000} /></MemoryRouter>)
    await wait(0)
    const rowEls = [...container.querySelectorAll('[data-testid="decision-item"]')]
    expect(rowEls).toHaveLength(2)
    for (const r of rowEls) expect(r.textContent).toContain('loop: Knowledge base update')
    // Blocking first: the card decision, with its card link AND its loop chip.
    await act(async () => { (rowEls[0].querySelector('button[aria-label^="Review"]') as HTMLButtonElement).click() })
    const card = document.querySelector('[data-testid="decision-popup"]')!
    expect(card.getAttribute('data-decision-id')).toBe('2')
    expect(card.querySelector('[data-testid="decision-card-link"]')?.textContent).toContain('#902180')
    const chip = card.querySelector('[data-testid="stack-loop-chip"]')!
    expect(chip.getAttribute('href')).toBe('/loops/12')
    expect(chip.textContent).toContain('Loop L-12')
    await cleanup()
    // A decision on the loop as a whole: no card link, the chip leads to the loop.
    items = [{ decision: decision(1), card: null, loop, urgency: 'running' }]
    const again = await render(<MemoryRouter><NeedsYouPage autoAdvanceMs={20} pollMs={60_000} /></MemoryRouter>)
    await wait(0)
    await act(async () => { (again.container.querySelector('[data-testid="decision-item"] button[aria-label^="Review"]') as HTMLButtonElement).click() })
    const only = document.querySelector('[data-testid="decision-popup"]')!
    expect(only.querySelector('[data-testid="decision-card-link"]')).toBeNull()
    expect(only.querySelector('[data-testid="stack-loop-chip"]')?.getAttribute('href')).toBe('/loops/12')
  })

  it('the decision log (your recent decisions) shows the loop chip', async () => {
    reply = r => {
      if (r.url.endsWith('/decisions/queue')) return json(200, { items: [], count: 0, cleared: 0 })
      if (r.url.endsWith('/decisions/queue/count')) return json(200, { count: 0 })
      if (r.url.includes('/decisions/queue/history')) return json(200, { items: [{ decision: decision(3, { state: 'decided', chosen: 'A', decided_at: '2026-12-04 11:00:00' }), card: null, loop }] })
      return json(404, { error: 'not mocked' })
    }
    const { container } = await render(<MemoryRouter><NeedsYouPage autoAdvanceMs={20} pollMs={60_000} /></MemoryRouter>)
    await wait(0)
    await wait(0)
    const row = container.querySelector('[data-testid="recent-decision"]')!
    const chip = row.querySelector('[data-testid="recent-loop-chip"]')!
    expect(chip.getAttribute('href')).toBe('/loops/12')
    expect(chip.textContent).toContain('Knowledge base update')
  })

  it('a decision line in the bot chat shows the loop chip; one with no loop does not', async () => {
    reply = r => {
      if (r.url.endsWith('/decisions/4')) return json(200, { decision: decision(4) })
      if (r.url.endsWith('/decisions/5')) return json(200, { decision: decision(5, { loop_id: null, objective_id: 900 }) })
      return json(404, { error: 'not mocked' })
    }
    const { container } = await render(<MemoryRouter><ChatDecision id={4} /><ChatDecision id={5} /></MemoryRouter>)
    await wait(0)
    const chips = container.querySelectorAll('[data-testid="chat-decision-loop-chip"]')
    expect(chips).toHaveLength(1)
    expect(chips[0].getAttribute('href')).toBe('/loops/12')
    expect(container.querySelectorAll('[data-testid="decision-briefing"]')).toHaveLength(2)
  })
})
