// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { ConnectedAppsSection } from './ConnectedAppsSection'
import { cleanup, click, render } from '../../test/render'

const { apiMock, ApiErrorStub } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
  ApiErrorStub: class ApiError extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  },
}))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorStub }))
vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ workspaces: [{ slug: 'example' }], labelOf: (s: string) => (s === 'example' ? 'Example' : s) }),
}))
vi.mock('../ui', async () => {
  const actual = await vi.importActual<typeof import('../ui')>('../ui')
  return { ...actual, useConfirm: () => ({ confirm: vi.fn(async () => true), confirmDialog: null }) }
})

const GRANT = {
  id: 4,
  client_id: 'mcp_abc',
  client_name: 'Claude',
  client_uri: 'https://claude.ai',
  scopes: ['board:read', 'vault:read'],
  workspaces: ['example'],
  created_at: '2026-11-15 10:00:00',
  last_used_at: null,
  revoked_at: null,
}

const FORBIDDEN = () => new ApiErrorStub(403, { error: 'Only an admin can turn MCP OAuth on or off' }, '403')
const OFF = () => new ApiErrorStub(404, { error: 'mcp_oauth_disabled', error_description: 'off' }, '404')
const SWITCH = (enabled: boolean, extra: Record<string, unknown> = {}) => ({ enabled, source: 'setting', env_var: 'CC_MCP_OAUTH_ENABLED', locked_by_env: false, issuer: 'https://ops.example', mcp_url: 'https://ops.example/api/mcp', ...extra })

/**
 * Route the api.get mock: each grants answer is used once in order (the last
 * repeats); /oauth/settings answers the switch, or 403 for a non-admin.
 * /oauth/status (asked first, obj 904936) is worked out from those two unless
 * `statuses` gives it: an admin is whoever /oauth/settings answers, and it is
 * on when the switch says so (for a member: unless the grants answer is OFF).
 */
function mockGets(grants: Array<unknown | Error>, settings: Array<unknown | Error> = [FORBIDDEN()], statuses?: Array<unknown | Error>) {
  const g = [...grants]; const st = [...settings]; const ss = statuses ? [...statuses] : null
  const next = (q: Array<unknown | Error>) => (q.length > 1 ? q.shift() : q[0])
  apiMock.get.mockImplementation(async (path: string) => {
    let v: unknown
    if (path === '/oauth/status') {
      if (ss) v = next(ss)
      else {
        const can_manage = !(st[0] instanceof Error)
        const enabled = can_manage ? (st[0] as { enabled: boolean }).enabled : !(g[0] instanceof ApiErrorStub && g[0].status === 404)
        v = { enabled, can_manage }
      }
    } else v = next(path === '/oauth/settings' ? st : g)
    if (v instanceof Error) throw v
    return v
  })
}

const paths = () => apiMock.get.mock.calls.map(c => c[0] as string)

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
}

describe('ConnectedAppsSection', () => {
  beforeEach(() => {
    apiMock.get.mockReset()
    apiMock.put.mockReset()
    apiMock.del.mockReset()
  })
  afterEach(async () => { await cleanup() })

  it('shows an empty state when nothing is connected', async () => {
    mockGets([{ grants: [] }])
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    // With OAuth on the list still loads: status first, then the grants.
    expect(paths()).toEqual(['/oauth/status', '/oauth/grants'])
    expect(container.textContent).toContain('No connected apps')
    // Not an admin → no switch.
    expect(container.querySelector('[data-testid="mcp-oauth-switch"]')).toBeNull()
  })

  it('lists each app with plain-language permissions and its workspaces', async () => {
    mockGets([{ grants: [GRANT] }])
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    expect(container.textContent).toContain('Claude')
    expect(container.textContent).toContain('claude.ai')
    expect(container.textContent).toContain('Read cards')
    expect(container.textContent).toContain('Read Context')
    expect(container.textContent).toContain('Example')
    expect(container.textContent).not.toContain('board:read')
  })

  it('Disconnect revokes the grant and reloads', async () => {
    mockGets([{ grants: [GRANT] }, { grants: [{ ...GRANT, revoked_at: '2026-11-15 11:00:00' }] }])
    apiMock.del.mockResolvedValue({ ok: true })
    const { container } = await render(<ConnectedAppsSection />)
    await settle()
    await click(container.querySelector('button[aria-label="Actions for Claude"]'))
    const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(x => x.textContent?.includes('Disconnect'))
    await click(item ?? null)
    await settle()
    expect(apiMock.del).toHaveBeenCalledWith('/oauth/grants/4')
    expect(container.textContent).toContain('disconnected')
  })

  describe('when MCP OAuth is switched off (the default)', () => {
    it('tells a member it is off and that an admin turns it on — no list, no switch', async () => {
      mockGets([OFF()])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const off = container.querySelector('[data-testid="mcp-oauth-off"]')
      expect(off?.textContent).toContain('MCP sign-in (OAuth) is turned off on this install')
      expect(off?.textContent).toContain('An admin turns it on in Settings → API & MCP → Connected apps')
      // obj 904936: off is read from /oauth/status, so the request that 404s is never sent,
      // and a member never asks for the admin-only switch (a 403) either.
      expect(paths()).toEqual(['/oauth/status'])
      expect(container.textContent).not.toContain('No connected apps')
      expect(container.textContent).not.toContain('Could not load')
      expect(container.querySelector('[data-testid="mcp-oauth-switch"]')).toBeNull()
    })

    it('gives an admin the switch, and turning it on calls PUT /oauth/settings and reloads', async () => {
      mockGets([{ grants: [] }], [SWITCH(false), SWITCH(true)])
      apiMock.put.mockResolvedValue(SWITCH(true))
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      expect(paths()).not.toContain('/oauth/grants')
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]')
      expect(sw?.getAttribute('aria-checked')).toBe('false')
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')?.textContent).toContain('Turn on the switch above')
      await click(sw)
      await settle()
      expect(apiMock.put).toHaveBeenCalledWith('/oauth/settings', { enabled: true })
      expect(paths()).toContain('/oauth/grants')
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')).toBeNull()
      expect(container.textContent).toContain('No connected apps')
    })

    it('shows the connector URL and lets an admin edit the allowed return addresses', async () => {
      const defaults = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect']
      const edited = ['https://claude.ai/api/mcp/auth_callback', 'https://mcp.example.org/cb']
      const view = SWITCH(true, { redirect_uris: defaults })
      mockGets([{ grants: [] }], [view])
      apiMock.put.mockResolvedValue({ ...view, redirect_uris: edited })
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      expect(container.querySelector('[data-testid="mcp-oauth-url"]')?.textContent).toContain('https://ops.example/api/mcp')
      const ta = container.querySelector('[data-testid="mcp-oauth-hosts"] textarea') as HTMLTextAreaElement
      expect(ta.value).toBe(defaults.join('\n'))
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(ta, edited.join('\n'))
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const save = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Save addresses')
      await click(save ?? null)
      await settle()
      expect(apiMock.put).toHaveBeenCalledWith('/oauth/settings', { redirect_uris: edited })
      expect(ta.value).toBe(edited.join('\n'))
    })

    it('with no public URL the switch cannot be turned on and says why', async () => {
      mockGets([OFF()], [SWITCH(false, { issuer: null, mcp_url: null })])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]') as HTMLButtonElement | null
      expect(sw?.disabled || sw?.hasAttribute('data-disabled')).toBe(true)
      expect(container.querySelector('[data-testid="mcp-oauth-no-issuer"]')?.textContent).toContain('public URL')
      expect(container.querySelector('[data-testid="mcp-oauth-url"]')).toBeNull()
    })

    it('an env-pinned switch is shown disabled with the variable name', async () => {
      mockGets([OFF()], [SWITCH(false, { source: 'env', locked_by_env: true })])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const sw = container.querySelector('[data-testid="mcp-oauth-switch"] [role="switch"]') as HTMLButtonElement | null
      expect(sw?.disabled || sw?.hasAttribute('data-disabled')).toBe(true)
      expect(container.textContent).toContain('CC_MCP_OAUTH_ENABLED')
    })

    it('still says off (no error) when it is switched off between the status and the grants request', async () => {
      mockGets([OFF()], [FORBIDDEN()], [{ enabled: true, can_manage: false }])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="connected-apps-error"]')).toBeNull()
    })
  })

  describe('when a request fails for another reason (obj 904936)', () => {
    it('with OAuth on, a failed grants request shows a plain error and a retry that works, not a blank area', async () => {
      mockGets([new ApiErrorStub(500, { error: 'Database is busy' }, '500'), { grants: [GRANT] }], [FORBIDDEN()], [{ enabled: true, can_manage: false }])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      const err = container.querySelector('[data-testid="connected-apps-error"]')
      expect(err?.textContent).toContain('Connected apps could not be loaded')
      expect(err?.textContent).toContain('Database is busy')
      expect(container.querySelector('[data-testid="mcp-oauth-off"]')).toBeNull()
      expect(container.textContent).not.toContain('No connected apps')
      await click(Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Try again') ?? null)
      await settle()
      expect(container.querySelector('[data-testid="connected-apps-error"]')).toBeNull()
      expect(container.textContent).toContain('Claude')
    })

    it('a failed status request shows a plain error and never guesses by asking for the grants', async () => {
      mockGets([{ grants: [GRANT] }], [FORBIDDEN()], [new ApiErrorStub(500, { error: 'Server error' }, '500')])
      const { container } = await render(<ConnectedAppsSection />)
      await settle()
      expect(container.querySelector('[data-testid="connected-apps-error"]')?.textContent).toContain('Server error')
      expect(paths()).toEqual(['/oauth/status'])
    })
  })
})
