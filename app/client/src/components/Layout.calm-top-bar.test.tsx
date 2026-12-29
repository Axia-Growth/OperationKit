// @vitest-environment jsdom
/**
 * obj 904935 (design review 2026-12-22): a calmer top bar, nothing removed.
 *  - Phone bar: brand, workspace, today's spend (quiet text), the bell and the
 *    person. The theme switch moved into the person's menu.
 *  - Every control in the bar has an accessible name.
 *  - The workspace list opens directly under its trigger, in the sidebar too.
 *  - A card page has its own breadcrumb, so the desktop bar prints no title over it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Layout } from './Layout'

type TestUser = { id: number; username: string; role: string; workspaces: { role: string; workspace: string }[] }
const auth = vi.hoisted(() => ({ user: null as TestUser | null }))
const toggleTheme = vi.hoisted(() => vi.fn())

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: auth.user, logout: vi.fn() }) }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../preview/BoardShell', () => ({ useBoardTheme: () => ({ theme: 'light', toggleTheme }) }))
vi.mock('../hooks/useWorkspaces', () => ({
  invalidateWorkspacesCache: vi.fn(),
  useWorkspaces: () => ({
    workspaces: [{ slug: 'acme', name: 'Acme' }, { slug: 'northwind', name: 'Northwind' }],
    slugs: ['acme', 'northwind'], labelOf: (s: string) => s, shortOf: (s: string) => s, loading: false,
  }),
}))
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('./UsageChip', () => ({
  UsageChip: ({ enabled }: { enabled: boolean }) => (enabled ? <a href="/system" aria-label="Usage today: $106.14 estimated" data-testid="usage-chip">$106</a> : null),
}))

const admin: TestUser = { id: 1, username: 'operator', role: 'admin', workspaces: [] }

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

describe('Layout — calmer top bar (obj 904935)', () => {
  let host: HTMLElement
  let root: Root
  beforeEach(() => {
    toggleTheme.mockClear()
    document.body.innerHTML = ''
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  })
  afterEach(() => { flushSync(() => root.unmount()); host.remove(); window.history.pushState({}, '', '/') })

  const mount = async (path = '/board') => {
    window.history.pushState({}, '', path)
    auth.user = admin
    flushSync(() => root.render(<Layout selectedWorkspaces={[]} onWorkspacesChange={() => {}}><div>page</div></Layout>))
    await flush()
  }
  const phoneBar = () => host.querySelector('.phone-top-bar') as HTMLElement
  const nameOf = (el: Element) => {
    const label = el.getAttribute('aria-label')?.trim()
    if (label) return label
    const by = el.getAttribute('aria-labelledby')
    return (by ? document.getElementById(by)?.textContent?.trim() : '') || (el.textContent ?? '').trim()
  }

  it('the phone bar keeps workspace, spend, the bell and the person; the theme switch is no longer a chip in it', async () => {
    await mount()
    const bar = phoneBar()
    expect(bar.querySelector('[data-testid="org-switcher"]')).not.toBeNull()
    expect(bar.querySelector('[data-testid="usage-chip"]')).not.toBeNull()
    expect(bar.querySelector('button[aria-label^="Notifications"]')).not.toBeNull()
    expect(bar.querySelector('button[aria-label="Account menu"]')).not.toBeNull()
    expect(bar.querySelector('button[aria-label^="Switch to"]')).toBeNull()
    // brand link + workspace + spend + bell + person = 5 controls (was 6 with the theme button).
    expect(bar.querySelectorAll('button, a[href]')).toHaveLength(5)
  })

  it('the theme switch is still reachable on a phone: a row of the person menu that toggles the theme', async () => {
    await mount()
    flushSync(() => (phoneBar().querySelector('button[aria-label="Account menu"]') as HTMLButtonElement).click())
    await flush()
    const menu = document.querySelector('[role="menu"]') as HTMLElement
    const row = Array.from(menu.querySelectorAll('[role="menuitem"]')).find(r => r.textContent?.trim() === 'Switch to dark mode') as HTMLElement
    expect(row).toBeTruthy()
    flushSync(() => row.click())
    await flush()
    expect(toggleTheme).toHaveBeenCalledTimes(1)
  })

  it('every button and link in the phone bar and the sidebar has an accessible name', async () => {
    await mount()
    const controls = [
      ...phoneBar().querySelectorAll('button, a[href]'),
      ...host.querySelectorAll('nav[aria-label="Primary"] button, nav[aria-label="Primary"] a[href]'),
    ]
    expect(controls.length).toBeGreaterThan(10)
    for (const el of controls) expect(nameOf(el), el.outerHTML.slice(0, 160)).not.toBe('')
  })

  it('icon-only bar buttons carry a tooltip, not a hover-only title=', async () => {
    await mount()
    for (const sel of ['button[aria-label^="Notifications"]', 'button[aria-label="Account menu"]']) {
      const btn = phoneBar().querySelector(sel) as HTMLElement
      expect(btn.getAttribute('title'), sel).toBeNull()
      const tipId = btn.getAttribute('aria-labelledby') ?? btn.getAttribute('aria-describedby')
      expect(tipId && document.getElementById(tipId)?.getAttribute('role'), sel).toBe('tooltip')
    }
  })

  it('the workspace list opens directly under its trigger, lined up with it, in the sidebar and in the phone bar', async () => {
    await mount()
    const switchers = Array.from(host.querySelectorAll('[data-testid="org-switcher"]')) as HTMLElement[]
    expect(switchers).toHaveLength(2) // sidebar + phone bar
    for (const sw of switchers) {
      const trigger = sw.querySelector('[data-dropdown-trigger]') as HTMLElement
      flushSync(() => trigger.click())
      await flush()
      const panel = sw.querySelector('[data-dropdown-panel]') as HTMLElement
      expect(panel.getAttribute('data-dropdown-side')).toBe('bottom')
      expect(panel.getAttribute('data-dropdown-align')).toBe('start')
      flushSync(() => { panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      await flush()
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    }
  })

  it('the desktop bar shows "Board" on the board, and no second title over a card page (it has a breadcrumb)', async () => {
    await mount('/board')
    expect(host.querySelector('[data-testid="top-bar-title"]')?.textContent).toBe('Board')
    flushSync(() => root.unmount())
    root = createRoot(host)
    await mount('/o/902184')
    expect(host.querySelector('[data-testid="top-bar-title"]')).toBeNull()
  })
})
