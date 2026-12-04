// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'

/* obj 901866 — "Always show my usage": today's estimated spend + tokens sit in
   the persistent top bar on every main page, come from the SAME endpoint and
   the SAME computation as the System page headline, carry the spend disclaimer,
   link to System, and are neither shown nor fetched for a non-admin (the usage
   endpoints are admin-only and install-wide). */

const { apiMock, authState } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
  authState: { role: 'admin' as 'admin' | 'member' },
}))
vi.mock('../lib/api', () => ({ api: apiMock }))
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: authState.role, workspaces: [] }, logout: () => {} }),
}))
vi.mock('../context/nav', () => ({ useNavigate: () => () => {} }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'dark', toggleTheme: () => {} }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, records: [] }),
  invalidateWorkspacesCache: () => {},
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('../lib/optional-pages', () => ({ HAS_CHAT_PAGE: true }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

import { SPEND_DISCLAIMER, todayUsageTotals } from '../lib/usage-totals'
import { SYSTEM_ROUTE } from '../lib/routes'

const ACCOUNTS = {
  accounts: [
    { id: 'a', sessionsToday: 3, tokensToday: 1_500_000, costToday: 12.5 },
    { id: 'b', sessionsToday: 1, tokensToday: 200_000, costToday: 2.25 },
  ],
  untrackedToday: { cost: 1, tokens: 100_000, sessions: 1 },
  queue: [],
  earliestReset: null,
}

let root: Root
let host: HTMLDivElement

async function settle(n = 8) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

async function renderAt(path: string) {
  window.history.pushState({}, '', path)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { Layout } = await import('./Layout')
  root.render(
    <Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}>
      <div />
    </Layout>,
  )
  await settle()
}

beforeEach(() => {
  authState.role = 'admin'
  apiMock.get.mockReset()
  apiMock.get.mockImplementation((url: string) =>
    url === '/admin/accounts' ? Promise.resolve(ACCOUNTS) : Promise.resolve({ count: 0 }),
  )
})

afterEach(() => {
  root.unmount()
  host.remove()
  window.history.pushState({}, '', '/')
})

describe('usage chip in the app chrome (obj 901866)', () => {
  it.each(['/chat', '/', '/settings', '/context', '/workflows', SYSTEM_ROUTE])(
    'an admin sees it on %s without opening System',
    async path => {
      await renderAt(path)
      const chips = host.querySelectorAll('[data-testid="usage-chip"]')
      // One in the desktop bar, one (compact) in the phone bar.
      expect(chips.length).toBe(2)
    },
  )

  it('shows the same totals the System headline computes, from the same endpoint', async () => {
    await renderAt('/chat')
    expect(apiMock.get).toHaveBeenCalledWith('/admin/accounts')
    const expected = todayUsageTotals(ACCOUNTS)
    expect(expected).toEqual({ sessions: 5, tokens: 1_800_000, cost: 15.75 })
    const desktop = host.querySelector('[data-testid="desktop-top-bar"] [data-testid="usage-chip"]')!
    expect(Number(desktop.getAttribute('data-cost'))).toBe(expected.cost)
    expect(Number(desktop.getAttribute('data-tokens'))).toBe(expected.tokens)
    expect(desktop.querySelector('[data-testid="usage-chip-cost"]')?.textContent).toBe('$15.75')
    expect(desktop.querySelector('[data-testid="usage-chip-tokens"]')?.textContent).toBe('1.8M tokens')
    // The phone bar's compact chip: same totals, short dollars only.
    const chips = [...host.querySelectorAll('[data-testid="usage-chip"]')]
    const phone = chips.find(c => !c.closest('[data-testid="desktop-top-bar"]'))!
    expect(Number(phone.getAttribute('data-cost'))).toBe(expected.cost)
    expect(phone.querySelector('[data-testid="usage-chip-cost"]')?.textContent).toBe('$16')
  })

  it('carries the spend disclaimer word for word and links to System', async () => {
    await renderAt('/')
    for (const chip of host.querySelectorAll('[data-testid="usage-chip"]')) {
      expect(chip.getAttribute('href')).toBe(SYSTEM_ROUTE)
      expect(chip.getAttribute('aria-label')).toContain(SPEND_DISCLAIMER)
      expect(chip.getAttribute('title')).toContain(SPEND_DISCLAIMER)
      expect(chip.textContent).toContain('$')
    }
    const desktop = host.querySelector('[data-testid="desktop-top-bar"] [data-testid="usage-chip"]')!
    expect(desktop.textContent).toContain('est.')
  })

  it('is neither shown nor fetched for a non-admin', async () => {
    authState.role = 'member'
    await renderAt('/chat')
    expect(host.querySelector('[data-testid="usage-chip"]')).toBeNull()
    expect(apiMock.get).not.toHaveBeenCalledWith('/admin/accounts')
  })

  it('stays hidden when the usage call fails (no zeros pretending to be data)', async () => {
    apiMock.get.mockImplementation((url: string) =>
      url === '/admin/accounts' ? Promise.reject(new Error('403')) : Promise.resolve({ count: 0 }),
    )
    await renderAt('/chat')
    expect(host.querySelector('[data-testid="usage-chip"]')).toBeNull()
  })
})
