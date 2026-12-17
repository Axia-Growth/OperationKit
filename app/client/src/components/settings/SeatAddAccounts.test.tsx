// @vitest-environment jsdom
//
// "Add a model account" bar (obj 904178): a second Claude account and an
// OpenAI (ChatGPT / Codex) account are easy to find at the top of the seat
// list, say why you would add more than one, and open the same add flow as the
// engine section. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { SeatPool, type SeatSummary } from './SettingsSeats'
import { ADD_ACCOUNT_WHY } from './SeatAddAccounts'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

function seat(over: Partial<SeatSummary> = {}): SeatSummary {
  return {
    id: 'seat-1',
    label: 'Seat 1',
    kind: 'claude',
    priority: 1,
    enabled: true,
    health: 'healthy',
    available: true,
    cooldownUntil: null,
    consecutiveFailures: 0,
    credential: { kind: 'setup_token', last4: 'ab12', addedAt: '2026-01-02T00:00:00Z', expiresAt: '2027-01-02T00:00:00Z', expiry: null },
    sessions: { active: 2, today: 7 },
    usageToday: { tokens: 12500, cost: 1.5 },
    ...over,
  }
}

const { store, apiMock, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const store = { seats: [] as unknown[] }
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/admin/seats') return Promise.resolve({ seats: structuredClone(store.seats), kinds: ['claude', 'codex', 'grok'] })
      if (url.startsWith('/admin/seats/failover/')) return Promise.resolve({ workspace: 'main', enabled: false, order: ['claude', 'codex', 'grok'] })
      return Promise.resolve(null)
    }),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  }
  return { store, apiMock, ApiErrorMock }
})

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))
vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ slugs: ['main'], labelOf: (s: string) => s.toUpperCase() }),
}))
vi.mock('../../components/ui', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../components/ui')
  return { ...actual, useConfirm: () => ({ confirm: vi.fn(async () => true), confirmDialog: null }) }
})


describe('Add a model account bar', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    for (const fn of [apiMock.post, apiMock.put, apiMock.patch, apiMock.del]) fn.mockReset()
    store.seats = [seat({ id: 's1', label: 'My Max plan' })]
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  async function render() {
    flushSync(() => root.render(<SeatPool />))
    await flush()
  }
  const bar = () => container.querySelector('[data-testid="seats-add-account"]') as HTMLElement
  const section = (kind: string) => container.querySelector(`section[aria-labelledby="seats-${kind}"]`) as HTMLElement

  it('sits above the engine sections, names each provider and says why to add more than one', async () => {
    await render()
    expect(bar()).toBeTruthy()
    expect(bar().textContent).toContain('Add a model account')
    expect(bar().textContent).toContain(ADD_ACCOUNT_WHY)
    const labels = Array.from(bar().querySelectorAll('button')).map(b => b.textContent?.trim())
    expect(labels).toEqual(['Add a Claude account', 'Add an OpenAI (ChatGPT) account', 'Add a Grok account', 'Add a Google AI account'])
    // Before the first engine section, so it is the first thing on the list.
    expect(bar().compareDocumentPosition(section('claude')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The Codex section says it is the OpenAI / ChatGPT subscription.
    expect(section('codex').textContent).toContain('ChatGPT Plus, Pro or Team subscription from OpenAI')
  })

  it('with one Claude account already added, "Add a Claude account" opens the add form with the second-account hint', async () => {
    apiMock.post.mockImplementation((url: string) => {
      if (url === '/admin/seats/claude-oauth/start') return Promise.resolve({ ok: true, loginId: 'l1', url: 'https://claude.com/cai/oauth/authorize?state=x', expiresAt: '2026-12-16T12:10:00Z' })
      return Promise.reject(new Error(`unexpected ${url}`))
    })
    await render()
    ;(bar().querySelector('[data-testid="seats-add-account-claude"]') as HTMLButtonElement).click()
    await flush()
    const form = section('claude').querySelector('[aria-label="Add Claude seat"]') as HTMLElement
    expect(form).toBeTruthy()
    expect(form.textContent).toContain('Adding another account? Open the link in a private window, or sign out of claude.ai first.')
  })

  it('"Add an OpenAI (ChatGPT) account" adds a Codex seat and starts its sign-in, with the hint', async () => {
    apiMock.post.mockImplementation((url: string) => {
      if (url === '/admin/seats') return Promise.resolve({ ok: true, seat: seat({ id: 's4', label: 'Codex seat 1', kind: 'codex', credential: { kind: 'cli_login', last4: null, addedAt: null, expiresAt: null, expiry: null, usable: false } }) })
      if (url === '/admin/seats/s4/login/start') return Promise.resolve({ ok: true, flow: 'device', url: 'https://auth.openai.com/device', userCode: 'ABCD-1234' })
      if (url === '/admin/seats/s4/login/status') return Promise.resolve({ ok: true, pending: true })
      return Promise.reject(new Error(`unexpected ${url}`))
    })
    await render()
    ;(bar().querySelector('[data-testid="seats-add-account-codex"]') as HTMLButtonElement).click()
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/admin/seats', { kind: 'codex', idempotencyKey: expect.any(String) })
    expect(section('codex').textContent).toContain('ABCD-1234')
    expect(section('codex').textContent).toContain('sign out of your OpenAI (ChatGPT) account first')
  })
})
