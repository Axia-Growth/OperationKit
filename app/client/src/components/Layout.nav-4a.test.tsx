// @vitest-environment jsdom
/**
 * obj 900495 (Sprint 4a) — there is no "More" section. Its items live in the
 * account dropdown. obj 900686 made that one flat list: Settings for everyone,
 * System / Agents for global admins, no Archive (the board has its own Archive
 * button) and no "Admin" sub-heading. The 390px bottom bar is ≤4 tabs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

type TestUser = { id: number; username: string; role: string; workspaces: { role: string; workspace: string }[] }
const auth = vi.hoisted(() => ({ user: null as TestUser | null }))

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: auth.user, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'dark', toggleTheme: vi.fn() }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], slugs: [], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false }),
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./AlertBell', () => ({ AlertBell: () => null }))
vi.mock('../lib/optional-pages', () => ({ HAS_CHAT_PAGE: true }))

const admin: TestUser = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
const member: TestUser = { id: 2, username: 'casey', role: 'member', workspaces: [{ role: 'member', workspace: 'a' }] }

describe('Layout — Sprint 4a navigation', () => {
  let host: HTMLElement
  let root: Root
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
  afterEach(() => { flushSync(() => root.unmount()); host.remove() })

  const mount = (u: TestUser) => {
    auth.user = u
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
  }
  const openAccountMenu = (which: 0 | 1 = 0) => {
    const btn = host.querySelectorAll('button[aria-label="Account menu"]')[which] as HTMLButtonElement
    flushSync(() => btn.click())
    return host.querySelector('[role="menu"]') as HTMLElement
  }
  const menuHrefs = (menu: HTMLElement) => Array.from(menu.querySelectorAll('a')).map(a => a.getAttribute('href'))

  it('has no "More" entry anywhere in the chrome, desktop or mobile', () => {
    mount(admin)
    const labels = Array.from(host.querySelectorAll('a, button')).map(e => (e.textContent ?? '').trim())
    expect(labels).not.toContain('More')
    expect(host.querySelector('a[href="/dashboard"]')).toBeNull()
    expect(host.querySelector('a[href="/agent-templates"]')).toBeNull()
  })

  it('admin dropdown: one flat list — Settings, System, Agents, then Log out (no Archive, no Admin heading)', () => {
    mount(admin)
    const menu = openAccountMenu()
    expect(menuHrefs(menu)).toEqual(['/settings', '/system', '/agents'])
    expect(menu.textContent).not.toContain('Archive')
    expect(menu.textContent).not.toContain('Admin')
    expect(menu.textContent).toContain('System')
    expect(menu.textContent).toContain('Log out')
  })

  it('a member sees Settings only — no Archive, no admin rows', () => {
    mount(member)
    const menu = openAccountMenu()
    expect(menuHrefs(menu)).toEqual(['/settings'])
    expect(menu.textContent).toContain('Log out')
    expect(menu.textContent).not.toContain('Admin')
  })

  it('the mobile avatar opens the same menu, plus Workflows for an admin (obj 902311)', () => {
    mount(admin)
    const menu = openAccountMenu(1)
    expect(menuHrefs(menu)).toEqual(['/settings', '/system', '/agents'])
    expect(menu.textContent).toContain('Workflows')
  })

  it("a member's phone menu has no Workflows row", () => {
    mount(member)
    const menu = openAccountMenu(1)
    expect(menu.textContent).not.toContain('Workflows')
  })

  // obj 902311 (Calm, Figma 32:1282): Needs you, Bots, Board, (Loops), Memory.
  it('mobile bottom bar is Needs you, Bots, Board, Memory (at most 5 tabs) and has no overflow button', () => {
    mount(admin)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[1] as HTMLElement
    const links = Array.from(bar.querySelectorAll('a'))
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/needs-you', '/chat', '/', '/knowledge'])
    expect(links.map(a => (a.textContent ?? '').trim())).toEqual(['Needs you', 'Bots', 'Board', 'Memory'])
    expect(bar.querySelector('button')).toBeNull()
  })

  // obj 902311 (Calm, Figma 32:356) — Context is called Memory now (URL unchanged); old labels stay gone.
  it('the desktop sidebar reads Needs you, Bots, Board, Memory, Workflows, Settings', () => {
    mount(admin)
    const bars = Array.from(host.querySelectorAll('nav[aria-label="Primary"]')) as HTMLElement[]
    expect(bars.length).toBe(2)
    // The sidebar also carries the brand-logo link to /.
    const links = Array.from(bars[0].querySelectorAll('a')).filter(a => !(a.getAttribute('aria-label') ?? '').endsWith(' home'))
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/needs-you', '/chat', '/', '/knowledge', '/jobs', '/settings'])
    expect(links.map(a => (a.textContent ?? '').trim())).toEqual(['Needs you', 'Bots', 'Board', 'Memory', 'Workflows', 'Settings'])
    expect(bars[0].textContent).not.toMatch(/Knowledge|Jobs|Context/)
  })

  it("a member's sidebar has no Workflows", () => {
    mount(member)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
    expect(bar.querySelector('a[href="/jobs"]')).toBeNull()
    expect(bar.querySelector('a[href="/settings"]')).not.toBeNull()
  })

  it('sidebar text is the lighter grey and its lines are plain grey (Operator, comment 10)', () => {
    mount(admin)
    const bar = host.querySelectorAll('nav[aria-label="Primary"]')[0] as HTMLElement
    expect(bar.className).toContain('bg-sidebar')
    expect(bar.className).toContain('border-line-default')
    const idle = bar.querySelector('a[href="/chat"]') as HTMLElement
    expect(idle.className).toContain('text-secondary')
    expect(idle.className.split(/\s+/)).not.toContain('text-primary')
  })

  it('Escape closes the account menu', () => {
    mount(admin)
    openAccountMenu()
    flushSync(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(host.querySelector('[role="menu"]')).toBeNull()
  })
})
