// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'

/* obj 902477 (audit F13) — the app shell draws the notifications bell and the
   usage chip twice: once in the desktop sidebar, once in the phone bar. CSS
   hides one set, but both stay mounted, and each used to poll on its own, so
   every /api/alerts and /api/admin/accounts request went out twice. The shell
   now holds one feed of each and both copies read it. */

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

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

const ACCOUNTS = {
  accounts: [{ id: 'a', sessionsToday: 1, tokensToday: 1_000, costToday: 2 }],
  untrackedToday: { cost: 0, tokens: 0, sessions: 0 },
  queue: [],
  earliestReset: null,
}

let root: Root
let host: HTMLDivElement

async function settle(n = 10) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

async function renderShell() {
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

const calls = (prefix: string) => apiMock.get.mock.calls.map(c => c[0] as string).filter(u => u.startsWith(prefix))

beforeEach(() => {
  authState.role = 'admin'
  apiMock.get.mockReset()
  apiMock.get.mockImplementation((url: string) => {
    if (url === '/admin/accounts') return Promise.resolve(ACCOUNTS)
    if (url.startsWith('/alerts')) return Promise.resolve({ alerts: [], unacked_count: 3 })
    return Promise.resolve({ count: 0 })
  })
})

afterEach(() => {
  root.unmount()
  host.remove()
})

describe('the shell polls each feed once (obj 902477)', () => {
  it('two bells on screen, one /api/alerts request on mount, one shared count', async () => {
    await renderShell()
    const bells = host.querySelectorAll('button[aria-label^="Notifications"]')
    expect(bells.length).toBe(2)
    for (const b of bells) expect(b.getAttribute('aria-label')).toBe('Notifications, 3 unread')
    expect(calls('/alerts')).toEqual(['/alerts?unacked=true&limit=50'])
  })

  it('two usage chips on screen, one /api/admin/accounts request on mount', async () => {
    await renderShell()
    expect(host.querySelectorAll('[data-testid="usage-chip"]').length).toBe(2)
    expect(calls('/admin/accounts')).toEqual(['/admin/accounts'])
  })

  it('a member: the bells still share one alerts request, usage is never fetched', async () => {
    authState.role = 'member'
    await renderShell()
    expect(calls('/alerts')).toHaveLength(1)
    expect(calls('/admin/accounts')).toHaveLength(0)
  })

  it('the shell draws exactly one <main> landmark', async () => {
    await renderShell()
    expect(host.querySelectorAll('main')).toHaveLength(1)
  })
})
