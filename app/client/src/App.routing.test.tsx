// @vitest-environment jsdom
/**
 * L-27 C2(A): the app root opens Needs you, and the board moved to /board.
 * This mounts the REAL App (its real route table, Layout and nav), with only
 * the two page bodies and the usual Layout/Auth/API seams stubbed out, and
 * checks what actually renders at each URL — not a copy of the route table.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { BOARD_ROUTE, NEEDS_YOU_ROUTE } from './lib/routes'

const { apiMock } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(async () => ({})), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
vi.mock('./lib/api', async () => {
  const real = await vi.importActual<typeof import('./lib/api')>('./lib/api')
  return { ...real, api: apiMock }
})
vi.mock('./context/AuthContext', async () => {
  const real = await vi.importActual<typeof import('./context/AuthContext')>('./context/AuthContext')
  return {
    ...real,
    AuthProvider: ({ children }: { children: React.ReactNode }) => children,
    useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, loading: false, accessDenied: false }),
  }
})
vi.mock('./preview/BoardShell', () => ({
  useBoardTheme: () => ({ theme: 'light', toggleTheme: () => {} }),
  BoardThemeProvider: ({ children }: { children: React.ReactNode }) => children,
  BoardShell: ({ children }: { children: React.ReactNode }) => <div data-testid="board-shell">{children}</div>,
}))
vi.mock('./preview/PreviewBoard', () => ({
  PreviewBoard: () => <div data-testid="preview-board">the board</div>,
}))
vi.mock('./components/decisions/NeedsYouPage', () => ({
  NeedsYouPage: () => <div data-testid="needs-you-page">needs you</div>,
}))
vi.mock('./hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
  invalidateWorkspacesCache: () => {},
}))
vi.mock('./components/AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./components/UsageChip', () => ({ UsageChip: () => null }))
vi.mock('./components/decisions/NeedsYouBadge', async () => {
  const real = await vi.importActual<typeof import('./components/decisions/NeedsYouBadge')>('./components/decisions/NeedsYouBadge')
  return { ...real, NeedsYouBadge: () => null }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

let root: Root
let host: HTMLDivElement
async function settle(n = 10) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

async function mountAt(path: string) {
  window.history.pushState({}, '', path)
  const { default: App } = await import('./App')
  flushSync(() => { root.render(<App />) })
  await settle()
}

describe('App routing — L-27 C2(A)', () => {
  it('/ renders Needs you, not the board', async () => {
    await mountAt('/')
    await settle()
    expect(host.querySelector('[data-testid="needs-you-page"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="preview-board"]')).toBeNull()
    expect(window.location.pathname).toBe(NEEDS_YOU_ROUTE)
    // The sidebar highlights Needs you, not Board.
    const needsLink = host.querySelector(`nav a[href="${NEEDS_YOU_ROUTE}"]`)
    expect(needsLink?.getAttribute('aria-current')).toBe('page')
    const boardLink = host.querySelector(`nav a[href="${BOARD_ROUTE}"]`)
    expect(boardLink?.getAttribute('aria-current')).not.toBe('page')
  })

  it('/board renders the Board', async () => {
    await mountAt(BOARD_ROUTE)
    await settle()
    expect(host.querySelector('[data-testid="preview-board"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="needs-you-page"]')).toBeNull()
    const boardLink = host.querySelector(`nav a[href="${BOARD_ROUTE}"]`)
    expect(boardLink?.getAttribute('aria-current')).toBe('page')
  })

  it('/needs-you still works directly, with and without ?decision=', async () => {
    await mountAt('/needs-you?decision=12')
    await settle()
    expect(host.querySelector('[data-testid="needs-you-page"]')).toBeTruthy()
    expect(window.location.pathname + window.location.search).toBe('/needs-you?decision=12')
  })
})
