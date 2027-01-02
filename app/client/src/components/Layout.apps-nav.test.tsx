import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

/* obj 905401 — Apps in the navigation.

   The apps a signed-in person may use (GET /api/apps) are listed under "Apps"
   in the desktop sidebar and in the phone account menu, and each one opens in
   its own browser tab at /apps/<slug>/. With no apps, nothing is drawn. */

const state = vi.hoisted(() => ({
  apps: [] as Array<{ slug: string; name: string; icon: string; description: string; url: string; workspaces: string[] }>,
  calls: [] as string[],
}))

vi.mock('../lib/api', async orig => {
  const real = await orig<typeof import('../lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      get: (path: string) => {
        state.calls.push(path)
        if (path === '/apps') return Promise.resolve({ apps: state.apps })
        return Promise.reject(new Error('not mocked'))
      },
    },
  }
})
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 2, username: 'anna', role: 'member', workspaces: [{ role: 'member', workspace: 'operationkit' }] }, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
}))
vi.mock('./lazy-overlays', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('./UsageChip', () => ({ UsageChip: () => null }))
vi.mock('./decisions/NeedsYouBadge', () => ({ NeedsYouBadge: () => null, useNeedsYouCount: () => ({ count: 0, refresh: async () => {} }) }))

const HELLO = { slug: 'hello-app', name: 'Hello App', icon: '👋', description: '', url: '/apps/hello-app/', workspaces: ['operationkit'] }
const PLAIN = { slug: 'plain', name: 'Plain App', icon: '', description: '', url: '/apps/plain/', workspaces: ['operationkit'] }

describe('Layout — Apps in the sidebar and the phone account menu (obj 905401)', () => {
  let host: HTMLElement
  let root: Root

  async function mount() {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
    for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }

  beforeEach(() => {
    state.apps = []
    state.calls = []
  })
  afterEach(() => { flushSync(() => root.unmount()); host.remove();  })

  const phoneMenu = () => {
    const btn = host.querySelectorAll('button[aria-label="Account menu"]')[1] as HTMLButtonElement
    flushSync(() => btn.click())
    return host.querySelector('[role="menu"]') as HTMLElement
  }

  it('lists the person\'s apps under "Apps" in the sidebar, each opening in its own tab', async () => {
    state.apps = [HELLO, PLAIN]
    await mount()
    expect(state.calls.filter(c => c === '/apps')).toHaveLength(1)
    const section = host.querySelector('[data-testid="sidebar-apps"]') as HTMLElement
    expect(section).not.toBeNull()
    expect(section.getAttribute('aria-label')).toBe('Apps')
    expect(section.textContent).toContain('Apps')
    const links = [...section.querySelectorAll('a')]
    expect(links.map(a => [a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')])).toEqual([
      ['/apps/hello-app/', '_blank', 'noopener noreferrer'],
      ['/apps/plain/', '_blank', 'noopener noreferrer'],
    ])
    expect(links[0].textContent).toContain('Hello App')
    expect(links[0].getAttribute('aria-label')).toBe('Hello App (opens in a new tab)')
  })

  it('lists them in the phone account menu as links that open a new tab', async () => {
    state.apps = [HELLO]
    await mount()
    const menu = phoneMenu()
    expect(menu.textContent).toContain('Apps')
    const row = menu.querySelector('[data-testid="account-app-hello-app"]') as HTMLAnchorElement
    expect(row).not.toBeNull()
    expect(row.getAttribute('href')).toBe('/apps/hello-app/')
    expect(row.getAttribute('target')).toBe('_blank')
    expect(row.textContent).toContain('Hello App')
    expect(row.getAttribute('rel')).toBe('noopener noreferrer')
    // The link is left to the browser (a new tab): the click is not cancelled and this tab does not navigate.
    let prevented: boolean | null = null
    host.addEventListener('click', e => { prevented = e.defaultPrevented; e.preventDefault() })
    flushSync(() => row.click())
    expect(prevented).toBe(false)
  })

  it('draws nothing when the person has no apps', async () => {
    await mount()
    expect(host.querySelector('[data-testid="sidebar-apps"]')).toBeNull()
    const menu = phoneMenu()
    expect(menu.querySelector('[data-testid^="account-app-"]')).toBeNull()
    expect([...menu.querySelectorAll('[role="menuitem"]')].some(e => (e.textContent ?? '').includes('Log out'))).toBe(true)
  })

  it('ignores an entry that does not point inside /apps/', async () => {
    state.apps = [HELLO, { ...PLAIN, slug: 'evil', url: 'https://evil.example.net/' }]
    await mount()
    const links = [...host.querySelectorAll('[data-testid="sidebar-apps"] a')]
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/apps/hello-app/'])
  })
})
