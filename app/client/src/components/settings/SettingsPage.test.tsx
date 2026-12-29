import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { SettingsPage } from './SettingsPage'

const auth = vi.hoisted(() => ({
  user: { id: 1, username: 'operator', role: 'admin', workspaces: [] } as {
    id: number; username: string; role: string; workspaces: { role: string }[]
  },
}))

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user }),
}))

// The real preloader imports every tab's module; these tests only need to see it called.
vi.mock('./settingsTabPreload', () => ({
  preloadSettingsTab: vi.fn(() => Promise.resolve()),
  preloadSettingsTabsWhenIdle: vi.fn(() => () => {}),
  isSettingsTabLoaded: () => true,
}))

// The Overview reads a few cheap statuses; each test says what they answer.
const apiGet = vi.hoisted(() => vi.fn())
const emailGet = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api: { get: apiGet } }))
vi.mock('../../lib/email', () => ({ emailApi: { get: emailGet } }))

const ADMIN_TABS = ['models', 'workspaces', 'branding', 'email', 'notifications', 'browser', 'knowledge-search', 'full-auto']
const EVERYONE_TABS = ['api-mcp', 'integrations', 'secrets', 'phone-app']
const ALL_TABS = [...EVERYONE_TABS, ...ADMIN_TABS]

describe('SettingsPage tabs', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    auth.user = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
    apiGet.mockReset()
    emailGet.mockReset()
    apiGet.mockRejectedValue(new Error('no status'))
    emailGet.mockRejectedValue(new Error('no status'))
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  function mount(path: string) {
    flushSync(() => {
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/settings" element={<SettingsPage />}>
              <Route index element={null} />
              {ALL_TABS.map(t => <Route key={t} path={t} element={<div>{`${t}-pane`}</div>} />)}
              <Route path="org" element={<div>org-pane</div>} />
              {/* Legacy paths still need to match so the router mounts SettingsPage,
                  which does the real redirect itself. */}
              <Route path="you" element={<div>you-pane</div>} />
              <Route path="connectors" element={<div>connectors-pane</div>} />
              <Route path="seats" element={<div>seats-pane</div>} />
              <Route path="account" element={<div>account-pane</div>} />
              <Route path="test-credentials" element={<div>test-credentials-pane</div>} />
              <Route path="overview" element={<div>overview-pane</div>} />
              <Route path="*" element={<div>unknown-pane</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      )
    })
  }

  const tabLabels = () => Array.from(container.querySelectorAll('[role="tab"]')).map(t => t.textContent)
  const sectionLabels = () => Array.from(container.querySelectorAll('[data-testid="settings-sections"] a')).map(a => a.textContent)
  const currentSection = () => container.querySelector('[data-testid="settings-sections"] a[aria-current="page"]')?.textContent
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

  describe('sections and Overview (obj 904936)', () => {
    it('opens on the Overview, not on API & MCP: one card per section with a link to each tab', () => {
      mount('/settings')
      expect(container.querySelector('[data-testid="settings-overview"]')).not.toBeNull()
      expect(container.textContent).not.toContain('api-mcp-pane')
      expect(currentSection()).toBe('Overview')
      // No tab row on the Overview: the tabs are inside the sections.
      expect(tabLabels()).toEqual([])
      expect(sectionLabels()).toEqual(['Overview', 'Connections', 'Team', 'Automation', 'Appearance'])
      const cards = Array.from(container.querySelectorAll('[data-testid="settings-overview"] h2')).map(h => h.textContent)
      expect(cards).toEqual(['Connections', 'Team', 'Automation', 'Appearance', 'Autonomy'])
      for (const t of ALL_TABS) {
        expect(container.querySelector(`[data-testid="settings-overview-link-${t}"]`)?.getAttribute('href'), t).toBe(`/settings/${t}`)
      }
    })

    it('groups the 12 tabs into Connections, Team, Automation and Appearance; the tab row shows one section', () => {
      const expected: Record<string, [string, string[]]> = {
        'api-mcp': ['Connections', ['API & MCP', 'Integrations', 'Secrets', 'Email', 'Notifications']],
        workspaces: ['Team', ['Workspaces']],
        'full-auto': ['Automation', ['Models', 'Full Auto', 'Browser', 'Knowledge search']],
        'phone-app': ['Appearance', ['Branding', 'Phone app']],
      }
      for (const [path, [section, labels]] of Object.entries(expected)) {
        flushSync(() => root.unmount())
        root = createRoot(container)
        mount(`/settings/${path}`)
        expect(currentSection(), path).toBe(section)
        expect(tabLabels(), path).toEqual(labels)
        expect(container.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe(`${section} settings`)
      }
    })

    it('every existing tab address still opens its own tab, selected, inside its section', () => {
      for (const t of ALL_TABS) {
        flushSync(() => root.unmount())
        root = createRoot(container)
        mount(`/settings/${t}`)
        expect(container.querySelector('[data-testid="settings-content"]')?.textContent, t).toBe(`${t}-pane`)
        expect(container.querySelector('[role="tab"][aria-selected="true"]'), t).not.toBeNull()
        expect(container.querySelector('[data-testid="settings-overview"]'), t).toBeNull()
      }
    })

    it('every old bookmark still lands on the tab it moved to', async () => {
      const old: Record<string, string> = {
        you: 'api-mcp', account: 'api-mcp', connectors: 'integrations', seats: 'models', org: 'workspaces', 'test-credentials': 'secrets',
      }
      for (const [from, to] of Object.entries(old)) {
        flushSync(() => root.unmount())
        root = createRoot(container)
        mount(`/settings/${from}`)
        await vi.waitFor(() => expect(container.textContent, from).toContain(`${to}-pane`))
      }
    })

    it('a section link opens the first tab of that section', async () => {
      mount('/settings')
      flushSync(() => container.querySelector<HTMLElement>('[data-testid="settings-section-automation"]')!.click())
      await vi.waitFor(() => expect(container.textContent).toContain('models-pane'))
      expect(currentSection()).toBe('Automation')
      flushSync(() => container.querySelector<HTMLElement>('[data-testid="settings-section-overview"]')!.click())
      await vi.waitFor(() => expect(container.querySelector('[data-testid="settings-overview"]')).not.toBeNull())
    })

    it('an address that is not a tab, and /settings/overview, open the Overview', async () => {
      for (const path of ['/settings/nope', '/settings/overview', '/settings/constructor']) {
        flushSync(() => root.unmount())
        root = createRoot(container)
        mount(path)
        await vi.waitFor(() => expect(container.querySelector('[data-testid="settings-overview"]'), path).not.toBeNull())
      }
    })

    it('a member sees no admin-only section, tab or Overview card, and an admin tab address sends them to the Overview', async () => {
      auth.user = { id: 2, username: 'member', role: 'member', workspaces: [{ role: 'member' }] }
      mount('/settings')
      // Team and Automation hold only admin tabs, so they are not shown at all.
      expect(sectionLabels()).toEqual(['Overview', 'Connections', 'Appearance'])
      expect(Array.from(container.querySelectorAll('[data-testid="settings-overview"] h2')).map(h => h.textContent)).toEqual(['Connections', 'Appearance'])
      for (const t of ADMIN_TABS) expect(container.querySelector(`[data-testid="settings-overview-link-${t}"]`), t).toBeNull()
      for (const t of EVERYONE_TABS) expect(container.querySelector(`[data-testid="settings-overview-link-${t}"]`), t).not.toBeNull()
      // The Autonomy block links only to admin pages.
      expect(container.querySelector('[data-testid="settings-overview-autonomy"]')).toBeNull()
      expect(container.querySelector('[data-testid="autonomy-links"]')).toBeNull()
      await settle()
      // No admin-only status is even asked for.
      expect(emailGet).not.toHaveBeenCalled()
      expect(apiGet.mock.calls.map(c => c[0])).toEqual(['/oauth/status'])

      for (const t of ADMIN_TABS) {
        flushSync(() => root.unmount())
        root = createRoot(container)
        mount(`/settings/${t}`)
        await vi.waitFor(() => expect(container.querySelector('[data-testid="settings-overview"]'), t).not.toBeNull())
        expect(container.textContent, t).not.toContain(`${t}-pane`)
      }
    })

    it('the Overview shows a plain status where one is cheap to read, and none when it cannot be read', async () => {
      emailGet.mockResolvedValue({ configured: false })
      apiGet.mockImplementation(async (path: string) => {
        if (path === '/oauth/status') return { enabled: false, can_manage: true }
        throw new Error('down')
      })
      mount('/settings')
      await vi.waitFor(() => expect(container.querySelector('[data-testid="settings-overview-status-email"]')?.textContent).toBe('Email: not set up'))
      expect(container.querySelector('[data-testid="settings-overview-status-api-mcp"]')?.textContent).toBe('MCP sign-in: off')
      // Full Auto could not be read: no status, and no error on the Overview.
      expect(container.querySelector('[data-testid="settings-overview-status-full-auto"]')).toBeNull()
      expect(container.querySelector('[role="alert"]')).toBeNull()
    })

    it('the Overview has an Autonomy block linking Full Auto, the per-agent and the per-workspace setting', () => {
      mount('/settings')
      const block = container.querySelector('[data-testid="settings-overview-autonomy"]')!
      expect(block.querySelector('[data-testid="autonomy-link-full-auto"]')?.getAttribute('href')).toBe('/settings/full-auto')
      expect(block.querySelector('[data-testid="autonomy-link-agent"]')?.getAttribute('href')).toBe('/agents')
      expect(block.querySelector('[data-testid="autonomy-link-workspace"]')?.getAttribute('href')).toBe('/jobs#queue-auto-start')
    })
  })

  it('a member gets Connections (API & MCP, Integrations, Secrets) and Appearance (Phone app) only', () => {
    auth.user = { id: 2, username: 'member', role: 'member', workspaces: [{ role: 'member' }] }
    mount('/settings/api-mcp')
    expect(tabLabels()).toEqual(['API & MCP', 'Integrations', 'Secrets'])
    expect(sectionLabels()).toEqual(['Overview', 'Connections', 'Appearance'])
  })

  it('has no build footer — it moved to System (polish F5, obj 900806)', () => {
    mount('/settings/api-mcp')
    expect(container.querySelector('[data-testid="build-footer"]')).toBeNull()
    expect(container.textContent).not.toContain('Build unknown')
  })

  it('wraps every tab in ONE content-width container (polish F5, obj 900806)', () => {
    for (const tab of ['models', 'api-mcp', 'integrations', 'secrets', 'workspaces']) {
      // MemoryRouter reads initialEntries once, so each tab gets a fresh root.
      flushSync(() => root.unmount())
      root = createRoot(container)
      mount(`/settings/${tab}`)
      const content = container.querySelector('[data-testid="settings-content"]')
      expect(content, tab).not.toBeNull()
      expect(content!.textContent).toContain(`${tab}-pane`)
      // The width is the page container's; the wrapper never sets its own cap.
      expect(content!.className).not.toMatch(/max-w-/)
      expect(container.querySelector('.max-w-\\[1200px\\]')).not.toBeNull()
      expect(container.querySelector('.max-w-\\[1600px\\]')).toBeNull()
    }
  })

  it('opens the Models pane for an admin', () => {
    mount('/settings/models')
    expect(container.textContent).toContain('models-pane')
  })

  it('keeps Secrets for a workspace admin who is not a global admin', () => {
    auth.user = { id: 3, username: 'wsadmin', role: 'member', workspaces: [{ role: 'admin' }] }
    mount('/settings/api-mcp')
    expect(tabLabels()).toEqual(['API & MCP', 'Integrations', 'Secrets'])
    flushSync(() => root.unmount())
    root = createRoot(container)
    mount('/settings/phone-app')
    expect(tabLabels()).toEqual(['Phone app'])
  })

  it('lets a plain member open /settings/secrets (their own secrets live there now, obj 900681)', () => {
    auth.user = { id: 2, username: 'member', role: 'member', workspaces: [{ role: 'member' }] }
    mount('/settings/secrets')
    expect(container.textContent).toContain('secrets-pane')
  })

  it('redirects the old /settings/you bookmark to /settings/api-mcp', async () => {
    mount('/settings/you')
    await vi.waitFor(() => expect(container.textContent).toContain('api-mcp-pane'))
  })

  it('redirects the old /settings/connectors bookmark to /settings/integrations', async () => {
    mount('/settings/connectors')
    await vi.waitFor(() => expect(container.textContent).toContain('integrations-pane'))
  })

  it('redirects the old /settings/seats bookmark to /settings/models', async () => {
    mount('/settings/seats')
    await vi.waitFor(() => expect(container.textContent).toContain('models-pane'))
  })

  it('opens Settings → Workspaces at /settings/workspaces with workspace copy (obj 900758)', () => {
    mount('/settings/workspaces')
    expect(container.textContent).toContain('workspaces-pane')
    expect(container.textContent).toContain('Workspaces and users.')
    expect(container.textContent).not.toMatch(/Organi[sz]ation/)
  })

  it('redirects the old /settings/org bookmark to /settings/workspaces (obj 900758)', async () => {
    mount('/settings/org')
    await vi.waitFor(() => expect(container.textContent).toContain('workspaces-pane'))
    expect(container.textContent).not.toContain('org-pane')
  })
})
