// @vitest-environment jsdom
/**
 * obj 904933 — plain names instead of internal codes on the faces a person
 * reads: the board card, the card page header, the cost panel on System. Each
 * raw value stays reachable on hover or under Details.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { Objective } from '@operationkit/shared'
import { cleanup, render } from '../test/render'

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }))
vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, api: { get: (...a: unknown[]) => getMock(...a), post: vi.fn(), patch: vi.fn(), del: vi.fn() } }
})

import { PreviewCard } from '../preview/PreviewCard'
import { ViewerHeader } from './session-viewer/ViewerHeader'
import { CostModule } from './CostModule'
import { CardTitleText } from './CardTitle'
import { resetCardLoopsForTest } from './loop-page/cardLoops'

const RAW = 'READ-ONLY (L-12): Audit the nightly backups'
const noop = () => {}

function card(extra: Record<string, unknown> = {}): Objective {
  return {
    id: 904001, title: RAW, description: '', status: 'working', workspace: 'demo',
    agent_context: 'general', session_id: null, session_count: 0, total_cost_usd: 0,
    assigned_usernames: [], updated_at: new Date().toISOString(), created_at: new Date().toISOString(), ...extra,
  } as unknown as Objective
}

function header(o: Objective) {
  return (
    <MemoryRouter>
      <ViewerHeader
        objective={o} isActive={false} connState="live" time="" hasActivity={false}
        skillsInvoked={[]} subagentPersonas={[]} subagentWorkers={[]} agentLabel={s => s}
        showBrief={false} setShowBrief={noop} showCorrection={false} setShowCorrection={noop}
        setCorrectionError={noop} correctionSaved={false} onChangeStatus={noop}
        isFull={false} toggleSize={noop} onClose={noop} hideSizeToggle
      />
    </MemoryRouter>
  )
}

afterEach(async () => {
  await cleanup()
  resetCardLoopsForTest()
  getMock.mockReset()
})

describe('board card title', () => {
  it('shows the title without its machine prefix, a Read-only tag and a link to the goal', async () => {
    getMock.mockResolvedValue({ loops: {} })
    await render(<MemoryRouter><PreviewCard objective={card()} onOpen={noop} onChangeStatus={noop} /></MemoryRouter>)
    const title = document.querySelector<HTMLElement>('[data-testid="card-title"]')!
    expect(title.textContent).toBe('Audit the nightly backups')
    // The stored title is unchanged and on hover.
    expect(title.getAttribute('title')).toBe(RAW)
    const tags = document.querySelector<HTMLElement>('[data-testid="card-title-tags"]')!
    expect(tags.querySelector('[data-title-tag="read_only"]')?.textContent).toBe('Read-only')
    const goal = tags.querySelector<HTMLAnchorElement>('[data-testid="card-title-goal"]')!
    expect(goal.getAttribute('href')).toBe('/loops/12')
    expect(goal.textContent).toBe('Goal L-12')
  })

  it('leaves a normal title alone and adds no tag', async () => {
    getMock.mockResolvedValue({ loops: {} })
    await render(<MemoryRouter><PreviewCard objective={card({ title: 'Fix the login page' })} onOpen={noop} onChangeStatus={noop} /></MemoryRouter>)
    expect(document.querySelector('[data-testid="card-title"]')!.textContent).toBe('Fix the login page')
    expect(document.querySelector('[data-testid="card-title-tags"]')).toBeNull()
  })

  it('a list row shows the plain title with the stored one on hover', async () => {
    const r = await render(<CardTitleText title="L-13: Switch queue auto-start on" />)
    const span = r.container.querySelector('span')!
    expect(span.textContent).toBe('Switch queue auto-start on')
    expect(span.getAttribute('title')).toBe('Stored title: L-13: Switch queue auto-start on')
    const plain = await render(<CardTitleText title="Fix the login page" />)
    expect(plain.container.innerHTML).toBe('Fix the login page')
  })
})

describe('card page header', () => {
  it('shows the plain title; the stored title is on hover and under Details', async () => {
    getMock.mockResolvedValue({ loops: {} })
    await render(header(card()))
    const h = document.querySelector<HTMLElement>('[data-testid="card-page-title"]')!
    expect(h.textContent).toBe('Audit the nightly backups')
    expect(h.getAttribute('title')).toBe(RAW)
    expect(document.querySelector('[data-title-tag="read_only"]')).not.toBeNull()
    const details = document.querySelector<HTMLDetailsElement>('[data-testid="card-page-details"]')!
    expect(details.open).toBe(false)
    expect(details.querySelector('[data-testid="card-page-stored-title"]')?.textContent).toBe(`Stored title: ${RAW}`)
  })

  it('keeps "Copy session id" off the face: it sits inside the closed Details area', async () => {
    getMock.mockResolvedValue({ loops: {} })
    await render(header(card({ title: 'Fix the login page', session_id: 'cc-904001-1' })))
    const copy = Array.from(document.querySelectorAll('button')).filter(b => /Copy session id/.test(b.textContent ?? '') || /Copy session id/.test(b.getAttribute('aria-label') ?? ''))
    expect(copy).toHaveLength(1)
    const details = copy[0].closest('details')
    expect(details).not.toBeNull()
    expect(details!.getAttribute('data-testid')).toBe('card-page-details')
    expect(details!.open).toBe(false)
    expect(details!.querySelector('summary')?.textContent).toBe('Details')
    // The id itself is still reachable there.
    expect(details!.querySelector('[title="Session id: cc-904001-1"]')).not.toBeNull()
  })

  it('has no Details area when there is nothing to put in it', async () => {
    getMock.mockResolvedValue({ loops: {} })
    await render(header(card({ title: 'Fix the login page' })))
    expect(document.querySelector('[data-testid="card-page-details"]')).toBeNull()
  })
})

describe('System cost panel: By account', () => {
  const RESP = {
    start: '2026-12-22', end: '2026-12-22', tz: 'America/New_York', today: '2026-12-22',
    totals: { cost_usd: 12, tokens: 1000, sessions: 3 }, all_time_usd: 100,
    by_account: [
      { account_id: 's8', cost_usd: 8, tokens: 600, sessions: 2 },
      { account_id: 's4', cost_usd: 3, tokens: 300, sessions: 1 },
      { account_id: 'unknown', cost_usd: 1, tokens: 100, sessions: 1 },
    ],
  }
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cost-account"]'))

  it("shows each account's own name, with the s-number on hover", async () => {
    getMock.mockResolvedValue(RESP)
    await render(<MemoryRouter><CostModule accounts={[{ id: 's8', label: 'Claude Max (Operator)', kind: 'claude' }, { id: 's4', label: 'Seat s4', kind: 'codex' }]} /></MemoryRouter>)
    await vi.waitFor(() => expect(rows()).toHaveLength(3))
    const names = rows().map(r => r.querySelector('span')!)
    expect(names.map(n => n.textContent)).toEqual(['Claude Max (Operator)', 'Codex account 4', 'Untracked'])
    expect(names.map(n => n.getAttribute('title'))).toEqual(['Account id: s8', 'Account id: s4', 'Account id: unknown'])
    expect(rows().map(r => r.textContent).join(' ')).not.toMatch(/\bs8\b|\bs4\b/)
  })

  it('derives a name when the page has no account list', async () => {
    getMock.mockResolvedValue(RESP)
    await render(<MemoryRouter><CostModule /></MemoryRouter>)
    await vi.waitFor(() => expect(rows()).toHaveLength(3))
    expect(rows().map(r => r.querySelector('span')!.textContent)).toEqual(['AI account 8', 'AI account 4', 'Untracked'])
  })
})
