// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import type { AccessNeedView, ConnectorSummary } from '@operationkit/shared'
import { NeedsAccessRows, type AccessNeedsItem } from './AccessConnect'
import { ConnectorCard, type ConnectorActions } from '../connectors/ConnectorCard'
import { accessLinkTarget } from '../settings/SettingsConnectors'
import { render, click, cleanup } from '../../test/render'

/* obj 905149 — your-org card #902998: the Example CTO agent needed Gmail read,
   its connector list is fixed in the server's code, and the Needs access banner
   said "Open Settings" (which cannot grant it) with no way to clear the item.

   c1  code-locked agent: no Settings link; Reassign, Dismiss and Close card
   c3  Reassign lists only the agents the server says can have the connector
       and moves the card to the chosen one
   c4  an agent that CAN be granted it keeps a Settings link, and that link
       opens the connector's "Who can use it" editor on Settings → Integrations */

const SETTINGS = '/settings/integrations?connector=google-workspace&access=1'

const blocked = (over: Partial<AccessNeedView>): AccessNeedView => ({
  connector: 'google-workspace', label: 'Gmail', area: 'gmail', level: 'read', state: 'blocked', button: null,
  text: 'Example CTO cannot be given Gmail access from Settings: its list of connected accounts is fixed.',
  connect_kind: null, settings_path: null, settings_grantable: false, blocked_reason: 'bot_scope', ...over,
})

const item = (over: Partial<AccessNeedsItem> = {}): AccessNeedsItem => ({
  kind: 'decision', objective_id: 902998, title: 'Inbox sweep', workspace: 'your-org', decision_id: 529,
  option: { key: 'A', label: 'Add Gmail read access, then re-run' }, owner_user_id: 1, owner_name: 'operator',
  viewer_is_owner: true, needs: [blocked({})], since: '2026-12-20 10:00:00',
  actions: { dead_end: true, can_act: true, agent: { slug: 'example-cto', name: 'Example CTO' } }, ...over,
})

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

let calls: Array<{ url: string; method: string; body: unknown }>
beforeEach(() => {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    calls.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null })
    if (/\/access-needs\/reassign-options\?objective_id=902998$/.test(u)) {
      return json(200, { agent: { slug: 'example-cto', name: 'Example CTO' }, agents: [{ slug: 'example-cfo', name: 'Example CFO' }, { slug: 'general', name: 'General' }] })
    }
    if (/\/access-needs\/reassign-options\?objective_id=7$/.test(u)) return json(200, { agents: [] })
    if (/\/access-needs\/reassign$/.test(u)) return json(200, { ok: true })
    if (/\/access-needs\/dismiss$/.test(u)) return json(200, { ok: true, dismissed: true })
    if (/\/objectives\/902998\/status$/.test(u)) return json(200, { id: 902998, status: 'cancelled' })
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
async function until(ok: () => boolean, max = 2000) {
  for (let i = 0; i < max; i++) {
    if (ok()) return
    await wait(0)
  }
}
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null
const settingsLinks = () => [...document.querySelectorAll('a')].filter(a => /settings/i.test(a.getAttribute('href') ?? '') || /settings/i.test(a.textContent ?? ''))

describe('Needs access banner for a code-locked agent (obj 905149)', () => {
  it('c1: shows no Open Settings link, one plain line, and Reassign, Dismiss and Close card', async () => {
    await render(<NeedsAccessRows items={[item()]} onChanged={() => {}} />)
    expect(settingsLinks()).toHaveLength(0)
    expect(document.body.textContent).not.toContain('Open Settings')
    expect(document.querySelector('[data-testid="access-need"]')?.textContent)
      .toBe('Example CTO cannot be given Gmail access from Settings: its list of connected accounts is fixed.')
    expect(button('Reassign')).not.toBeNull()
    expect(button('Dismiss')).not.toBeNull()
    expect(button('Close card')).not.toBeNull()
    expect(document.body.textContent).toContain('It cannot run with the agent on this card.')
    expect(document.body.textContent).not.toContain('It runs as soon as this is connected')
  })

  it('c1: an older server that still sends a Settings path for a need it marks not grantable gets no link either', async () => {
    await render(<NeedsAccessRows items={[item({ needs: [blocked({ settings_path: '/settings/connectors' })] })]} onChanged={() => {}} />)
    expect(settingsLinks()).toHaveLength(0)
  })

  it('c3: Reassign lists only the agents the server offers and moves the card to the chosen one', async () => {
    const onChanged = vi.fn()
    await render(<NeedsAccessRows items={[item()]} onChanged={onChanged} />)
    await click(button('Reassign'))
    await until(() => document.querySelector('[data-testid="access-reassign-select"]') !== null)
    const select = document.querySelector('[data-testid="access-reassign-select"]') as HTMLSelectElement
    expect([...select.options].map(o => [o.value, o.textContent])).toEqual([['example-cfo', 'Example CFO'], ['general', 'General']])
    expect(document.body.textContent).toContain('Move card #902998 from Example CTO to')
    await act(async () => {
      select.value = 'general'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click(button('Move card'))
    await until(() => onChanged.mock.calls.length > 0)
    const post = calls.find(c => c.url.endsWith('/access-needs/reassign'))
    expect(post).toMatchObject({ method: 'POST', body: { objective_id: 902998, agent: 'general' } })
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('c3: when no agent can have the connector, Reassign says so and offers no target', async () => {
    await render(<NeedsAccessRows items={[item({ objective_id: 7 })]} onChanged={() => {}} />)
    await click(button('Reassign'))
    await until(() => document.querySelector('[data-testid="access-reassign-none"]') !== null)
    expect(document.querySelector('[data-testid="access-reassign-none"]')?.textContent).toContain('No other agent in this workspace can have this access')
    expect(button('Move card')).toBeNull()
  })

  it('Dismiss withdraws the request with one call and reloads the list', async () => {
    const onChanged = vi.fn()
    await render(<NeedsAccessRows items={[item()]} onChanged={onChanged} />)
    await click(button('Dismiss'))
    await until(() => onChanged.mock.calls.length > 0)
    const writes = calls.filter(c => c.method !== 'GET')
    expect(writes).toEqual([{ url: expect.stringMatching(/\/access-needs\/dismiss$/), method: 'POST', body: { objective_id: 902998 } }])
  })

  it('Close card asks once, then closes the card through the normal status route', async () => {
    const onChanged = vi.fn()
    await render(<NeedsAccessRows items={[item()]} onChanged={onChanged} />)
    await click(button('Close card'))
    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(0)
    await click(button('Yes, close card #902998'))
    await until(() => onChanged.mock.calls.length > 0)
    expect(calls.find(c => c.method === 'PATCH')).toMatchObject({ url: expect.stringMatching(/\/objectives\/902998\/status$/), body: { status: 'cancelled' } })
  })

  it('someone who neither owns the card nor is an admin sees the line, not the buttons', async () => {
    await render(<NeedsAccessRows items={[item({ actions: { dead_end: true, can_act: false, agent: { slug: 'example-cto', name: 'Example CTO' } } })]} onChanged={() => {}} />)
    expect(button('Reassign')).toBeNull()
    expect(button('Dismiss')).toBeNull()
    expect(button('Close card')).toBeNull()
    expect(document.querySelector('[data-testid="access-dead-end-owner-only"]')?.textContent).toContain('Only operator or an admin')
  })
})

describe('Needs access banner for an agent that can be granted the connector (obj 905149)', () => {
  const grantable = () => item({
    needs: [blocked({
      text: 'Someone else assigned this card to its owner, and the owner has not allowed their Gmail on work assigned by others.',
      settings_path: SETTINGS, settings_grantable: true, blocked_reason: 'delegated_card',
    })],
    actions: { dead_end: false, can_act: true, agent: { slug: 'general', name: 'General' } },
  })

  it('c4: keeps the Open Settings link, pointed at that connector on Settings → Integrations, and shows no dead-end actions', async () => {
    await render(<NeedsAccessRows items={[grantable()]} onChanged={() => {}} />)
    const link = document.querySelector('[data-testid="access-need-settings"]') as HTMLAnchorElement
    expect(link.textContent).toBe('Open Settings')
    expect(link.getAttribute('href')).toBe(SETTINGS)
    expect(document.querySelector('[data-testid="access-dead-end-actions"]')).toBeNull()
    expect(button('Reassign')).toBeNull()
  })

  it('c4: that link is read by Settings → Integrations as "open Who can use it for this connector"', () => {
    const url = new URL(SETTINGS, 'https://ok.example.test')
    expect(url.pathname).toBe('/settings/integrations')
    expect(accessLinkTarget(url.search)).toBe('google-workspace')
    expect(accessLinkTarget('?connector=google-workspace')).toBeNull()
    expect(accessLinkTarget('')).toBeNull()
  })

  it('c4: the connector card the link opens starts with the "Who can use it" editor open, where the grant is made', async () => {
    const google = {
      id: 'google-workspace', name: 'Google Workspace', description: 'd', products: [],
      connect: { kind: 'oauth', button_label: 'Connect' }, available: true, unavailable_reason: null, can_check: false,
      status: { state: 'connected', account: 'operator@example.com', details: [], connected_at: null, checked_at: null, error: null, reconnect: null },
      access: { agents: null, workspaces: null }, auth_path: null, oauth_setup: null, setup_guide: null, shared_app: null,
    } as unknown as ConnectorSummary
    const actions: ConnectorActions = { connect: vi.fn(async () => true), check: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), saveAccess: vi.fn(async () => {}) }
    const linked = await render(<ConnectorCard connector={google} actions={actions} agents={[]} workspaces={[]} openAccess />)
    expect(linked.container.querySelector('#connector-access-google-workspace')).not.toBeNull()
    expect(linked.container.querySelector('[aria-controls="connector-access-google-workspace"]')?.getAttribute('aria-expanded')).toBe('true')
    await cleanup()
    // Without the link the editor stays closed, as before.
    const plain = await render(<ConnectorCard connector={google} actions={actions} agents={[]} workspaces={[]} />)
    expect(plain.container.querySelector('#connector-access-google-workspace')).toBeNull()
  })
})
