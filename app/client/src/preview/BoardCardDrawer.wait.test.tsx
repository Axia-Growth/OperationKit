// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import type { Objective, RuntimeWait } from '@operationkit/shared'
import { cleanup, render } from '../test/render'

/* obj 902850 (L-27 B3): the card drawer says a waiting card is waiting, why,
   since when, and that nothing is needed from the person. */

const seat: RuntimeWait = { state: 'waiting_for_seat', reason: 'Every Codex account is busy or at its limit. This card starts again on its own when one is free.', since: new Date(Date.now() - 4 * 60_000).toISOString() }
const base = {
  id: 902850, title: 'Truthful runtime states', status: 'working', workspace: 'operationkit',
  session_id: 'cc-902850-1', parent_id: null, has_blockers: 0, bot_owner: 'operation-kit-dev', bot_owner_name: 'Operation Kit Dev',
  assigned_usernames: [], created_at: '2026-12-11T06:00:00Z', updated_at: '2026-12-11T06:40:00Z',
} as unknown as Objective

let detail: Record<string, unknown> = {}
vi.mock('../lib/api', () => ({
  api: {
    get: (url: string) => Promise.resolve(url === '/objectives/902850' ? detail : url.includes('/progress') ? { events: [] } : url.startsWith('/decisions') ? { decisions: [] } : {}),
    post: () => Promise.resolve({}),
  },
}))
vi.mock('../components/loop-page/cardLoops', () => ({ useCardLoop: () => null }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))

const { BoardCardDrawer } = await import('./BoardCardDrawer')

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
afterEach(cleanup)

async function open(card: Objective) {
  detail = { ...card }
  await render(<BoardCardDrawer objective={card} subCards={[]} onClose={vi.fn()} onChangeStatus={vi.fn()} onOpenFull={vi.fn()} />)
  await settle()
  return document.querySelector<HTMLElement>('[data-testid="card-drawer"]')!
}

describe('BoardCardDrawer waiting state', () => {
  it('working card waiting for a seat: the chip and a section say so in plain words', async () => {
    const d = await open({ ...base, runtime_wait: seat } as Objective)
    const chip = d.querySelector('[data-tone]')!
    expect(chip.getAttribute('data-tone')).toBe('warn')
    expect(chip.textContent).toBe('Waiting for seat')
    const section = d.querySelector<HTMLElement>('[data-testid="drawer-wait"]')!
    expect(section.getAttribute('data-wait')).toBe('waiting_for_seat')
    expect(section.textContent).toContain('Waiting for seat')
    expect(section.textContent).toContain(seat.reason)
    expect(section.textContent).toMatch(/Waiting since .*\. Nothing is needed from you\./)
    expect(section.textContent).not.toMatch(/[—–]/)
    expect(d.querySelector('[data-testid="drawer-needs-you"]')).toBeNull()
  })

  it('a review card that is only waiting does not read Ready for review', async () => {
    const d = await open({ ...base, status: 'review', session_id: null, ai_review_verdict: 'pass', runtime_wait: { state: 'blocked', reason: 'The server is out of disk space. This card restarts on its own once space is back.' } } as Objective)
    const chip = d.querySelector('[data-tone]')!
    expect(chip.textContent).toBe('Blocked')
    expect(chip.getAttribute('data-tone')).toBe('bad')
    expect(d.querySelector('[data-testid="drawer-wait"]')?.textContent).toContain('out of disk space')
    expect(d.textContent).not.toContain('Ready for review')
  })

  it('no waiting state, no section; a card that needs the person shows the ask, not the wait', async () => {
    const plain = await open({ ...base, runtime_wait: null } as Objective)
    expect(plain.querySelector('[data-testid="drawer-wait"]')).toBeNull()
    await cleanup()
    const needs = await open({ ...base, status: 'review', session_id: null, has_blockers: true, runtime_wait: seat } as Objective)
    expect(needs.querySelector('[data-testid="drawer-wait"]')).toBeNull()
    expect(needs.querySelector('[data-tone]')?.textContent).toBe('Needs you')
  })
})
