import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { SecretAccessMatrix, type SecretMatrix } from './SecretAccessMatrix'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* obj 902855: the one workspace by agent secret access table. Names only. */

let host: HTMLDivElement
let root: Root
let requests: Array<{ url: string; method: string; body: any }> = []
let devOn: boolean
let gtmAll: { enabled: boolean; mode: 'read' | 'write' }

let grants: Record<string, { hosts: string[]; mode: 'read' | 'write' | 'custom' } | null> = {}
let cardEntries: Record<string, 'agent' | 'all' | null> = {}
const cell = (usable: boolean, detail: string, card_env = true, key = '') => ({
  usable, reason: usable ? 'ok' : 'secrets_switched_off', detail, via: usable ? 'all_secrets' : null,
  card_env: card_env || !!cardEntries[key], grant: grants[key] ?? null, card_env_entry: cardEntries[key] ?? null,
})
function matrix(): SecretMatrix {
  return {
    workspace: 'ops',
    card_env_mode: 'enforce',
    secrets: [
      { name: 'CRM_API_KEY', scope: 'workspace', needs_host: false, confirmed_hosts: [], known_hosts: ['api.crm.example'] },
      { name: 'MAILER_KEY', scope: 'workspace', needs_host: true, confirmed_hosts: [], known_hosts: [] },
    ],
    agents: [
      {
        slug: 'dev', name: 'Dev', secrets_switch: { enabled: devOn, is_default: false }, full_access_here: true,
        all_secrets: { enabled: true, mode: 'write' }, usable_count: devOn ? 1 : 0,
        cells: {
          CRM_API_KEY: devOn ? cell(true, 'Dev can use CRM_API_KEY on api.crm.example.') : cell(false, 'Secret access is switched off for Dev in ops.'),
          MAILER_KEY: cell(false, 'MAILER_KEY has no confirmed address yet.', false, 'dev:MAILER_KEY'),
        },
      },
      {
        slug: 'gtm', name: 'GTM', secrets_switch: { enabled: true, is_default: true }, full_access_here: false,
        all_secrets: gtmAll, usable_count: 1,
        cells: { CRM_API_KEY: cell(true, 'GTM can read with CRM_API_KEY on api.crm.example.', true, 'gtm:CRM_API_KEY'), MAILER_KEY: cell(false, 'MAILER_KEY has no confirmed address yet.') },
      },
    ],
  }
}

beforeEach(() => {
  requests = []
  devOn = false
  gtmAll = { enabled: true, mode: 'read' }
  grants = {}
  cardEntries = {}
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method, body })
    if (method === 'PUT' && url.endsWith('/secret-access/switch')) devOn = body.enabled
    let change: unknown
    if (method === 'PUT' && url.endsWith('/secret-matrix')) {
      const k = `${body.slug}:${body.name}`
      if ('grant' in body) grants[k] = body.grant
      if ('card_env' in body) cardEntries[k] = body.card_env ? 'agent' : null
      if (body.all_secrets) gtmAll = body.all_secrets
      change = { saved: 'grant' in body ? { tool_switched_on: body.slug === 'dev' } : null }
    }
    const m = matrix()
    if (url.includes('agent=gtm')) { m.agents = m.agents.filter(a => a.slug === 'gtm'); m.agent_workspaces = ['ops', 'sales'] }
    return new Response(JSON.stringify(method === 'PUT' && !change ? { changed: true } : { matrix: m, change }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`)
const click = async (el: HTMLElement) => { await act(async () => { el.click() }); await flush() }
async function render() {
  await act(async () => { root.render(<SecretAccessMatrix workspace="ops" />) })
  await flush()
}

describe('secret access matrix', () => {
  it('reads one route and shows a row per secret name and a column per agent', async () => {
    await render()
    expect(requests).toEqual([{ url: '/api/agent-chat/workspaces/ops/secret-matrix', method: 'GET', body: null }])
    expect(q('matrix-secret-CRM_API_KEY')!.textContent).toBe('CRM_API_KEYWorkspace')
    expect(q('matrix-secret-MAILER_KEY')!.textContent).toBe('MAILER_KEYWorkspace · needs an address')
    expect([...host.querySelectorAll('table thead th')].map(th => th.textContent)).toEqual(['Secret name', 'Dev', 'GTM'])
    expect(q('matrix-agent-dev')!.textContent).toContain('Dev')
    expect(q('matrix-agent-gtm')!.textContent).toContain('GTM')
    expect(q('matrix-cell-gtm-CRM_API_KEY')!.textContent).toBe('Chat: yesCards: yes')
    expect(q('matrix-cell-dev-MAILER_KEY')!.textContent).toBe('Chat: noCards: no')
  })

  it('Full access is shown as context only: the agent with Full access is off because its own switch is off', async () => {
    await render()
    expect(q('matrix-agent-dev')!.textContent).toContain('has Full access')
    expect(q('matrix-switch-dev')!.getAttribute('aria-checked')).toBe('false')
    expect(q('matrix-cell-dev-CRM_API_KEY')!.textContent).toBe('Chat: noCards: yes')
    expect(host.textContent).toContain('Full access does not change it')
  })

  it('a cell opens the plain reason, and every cell is a 44px target', async () => {
    await render()
    const c = q('matrix-cell-dev-CRM_API_KEY')!
    expect(c.className).toContain('min-h-[44px]')
    await click(c)
    expect(q('secret-access-matrix-detail')!.textContent).toContain('Secret access is switched off for Dev in ops.')
    await click(c)
    expect(q('secret-access-matrix-detail')).toBeNull()
  })

  it('the switch in an agent column sends one request for that agent and re-reads the table', async () => {
    const changed = vi.fn()
    await act(async () => { root.render(<SecretAccessMatrix workspace="ops" onChanged={changed} />) })
    await flush()
    await click(q('matrix-switch-dev')!)
    expect(requests.filter(r => r.method === 'PUT')).toEqual([{ url: '/api/agent-chat/agents/dev/secret-access/switch', method: 'PUT', body: { workspace: 'ops', enabled: true } }])
    expect(q('matrix-switch-dev')!.getAttribute('aria-checked')).toBe('true')
    expect(q('matrix-cell-dev-CRM_API_KEY')!.textContent).toBe('Chat: yesCards: yes')
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('shows names only: an open cell has address boxes and nothing for a value, and no request asks for one', async () => {
    await render()
    await click(q('matrix-cell-gtm-CRM_API_KEY')!)
    expect(host.querySelectorAll('input[type="password"], textarea')).toHaveLength(0)
    for (const i of host.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"]):not([aria-hidden="true"])')) expect(i.getAttribute('aria-label')).toMatch(/[Aa]ddress|Find a secret name/)
    expect(host.textContent).toContain('Names only')
    for (const r of requests) expect(r.url).not.toMatch(/value|reveal|decrypt/)
  })
})

describe('changing one thing from the table (obj 902858)', () => {
  const setValue = async (el: HTMLInputElement, v: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
  }
  /** Choose an option of the shared Select (a button with a listbox), found by its label. */
  const pick = async (label: string, option: string) => {
    const trigger = host.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`)!
    await act(async () => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Ctor = type.startsWith('pointer') ? (globalThis.PointerEvent ?? MouseEvent) : MouseEvent
        trigger.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0 }))
      }
    })
    await flush()
    await act(async () => { Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(o => o.textContent?.trim() === option)!.click() })
    await flush()
  }
  const tablePuts = () => requests.filter(r => r.method === 'PUT' && r.url.endsWith('/secret-matrix'))

  it('picks one name for one agent with an address the admin confirms, in one request', async () => {
    const changed = vi.fn()
    await act(async () => { root.render(<SecretAccessMatrix workspace="ops" onChanged={changed} />) })
    await flush()
    await click(q('matrix-cell-dev-MAILER_KEY')!)
    // Nothing is picked and nothing is sent until Save.
    expect(q('matrix-own-mode')!.textContent).toContain('Not picked')
    expect(q<HTMLButtonElement>('matrix-own-save')!.disabled).toBe(true)
    await pick('What Dev may do with MAILER_KEY', 'Read only')
    await setValue(q<HTMLInputElement>('matrix-own-hosts')!, 'api.mailer.example')
    expect(tablePuts()).toEqual([])
    await click(q('matrix-own-save')!)
    expect(tablePuts()).toEqual([{ url: '/api/agent-chat/workspaces/ops/secret-matrix', method: 'PUT', body: { slug: 'dev', name: 'MAILER_KEY', grant: { hosts: ['api.mailer.example'], mode: 'read' } } }])
    expect(q('matrix-cell-dev-MAILER_KEY')!.textContent).toContain('picked')
    expect(q('secret-access-matrix-note')!.textContent).toContain('MAILER_KEY is picked for Dev.')
    expect(q('secret-access-matrix-note')!.textContent).toContain('Use secrets by name tool was switched on')
    expect(changed).toHaveBeenCalledTimes(1)
    // Not picked again removes exactly that entry.
    await pick('What Dev may do with MAILER_KEY', 'Not picked')
    await click(q('matrix-own-save')!)
    expect(tablePuts().at(-1)!.body).toEqual({ slug: 'dev', name: 'MAILER_KEY', grant: null })
  })

  it('a known address is only text in the box until Save', async () => {
    await render()
    await click(q('matrix-cell-gtm-CRM_API_KEY')!)
    await pick('What GTM may do with CRM_API_KEY', 'Read and write')
    expect(q<HTMLInputElement>('matrix-own-hosts')!.value).toBe('api.crm.example')
    expect(q<HTMLInputElement>('matrix-every-hosts')!.value).toBe('api.crm.example')
    expect(tablePuts()).toEqual([])
    await click(q('matrix-every-save')!)
    expect(tablePuts()).toEqual([{ url: '/api/agent-chat/workspaces/ops/secret-matrix', method: 'PUT', body: { slug: 'gtm', name: 'CRM_API_KEY', confirm_hosts: ['api.crm.example'] } }])
  })

  it('the card switch and the All workspace secrets choice are each one request for one agent', async () => {
    await render()
    await click(q('matrix-cell-dev-MAILER_KEY')!)
    expect(q('matrix-card-env-switch')!.className).toContain('min-h-[44px]')
    await click(q('matrix-card-env-switch')!)
    expect(tablePuts()).toEqual([{ url: '/api/agent-chat/workspaces/ops/secret-matrix', method: 'PUT', body: { slug: 'dev', name: 'MAILER_KEY', card_env: true } }])
    expect(q('matrix-cell-dev-MAILER_KEY')!.textContent).toContain('Cards: yes')
    await pick('All workspace secrets for GTM in ops', 'Only the names I pick')
    expect(tablePuts().at(-1)!.body).toEqual({ slug: 'gtm', all_secrets: { enabled: false, mode: 'read' } })
    expect(q('matrix-all-gtm')!.textContent).toContain('Only the names I pick')
  })

  it('a name allowed for every agent cannot be switched off for one agent here', async () => {
    cardEntries['gtm:CRM_API_KEY'] = 'all'
    await render()
    await click(q('matrix-cell-gtm-CRM_API_KEY')!)
    expect(q<HTMLButtonElement>('matrix-card-env-switch')!.disabled).toBe(true)
    expect(q('matrix-card-env')!.textContent).toContain('allowed for every agent')
  })

  it('with one agent it asks for that agent only, offers its workspaces, and opens the dialog for every agent on request', async () => {
    const every = vi.fn()
    await act(async () => { root.render(<SecretAccessMatrix workspace="ops" agent={{ slug: 'gtm', name: 'GTM' }} onEditForEveryAgent={every} />) })
    await flush()
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/api/agent-chat/workspaces/ops/secret-matrix?agent=gtm' })
    expect([...host.querySelectorAll('table thead th')].map(th => th.textContent)).toEqual(['Secret name', 'GTM'])
    await click(q('matrix-cell-gtm-CRM_API_KEY')!)
    await click(q('matrix-every-agent')!)
    expect(every).toHaveBeenCalledWith('CRM_API_KEY', 'workspace')
    await pick("Workspace for this agent's secret access", 'sales')
    expect(requests.at(-1)).toMatchObject({ method: 'GET', url: '/api/agent-chat/workspaces/sales/secret-matrix?agent=gtm' })
  })

  it('the copy uses no dash as punctuation', async () => {
    await render()
    await click(q('matrix-cell-dev-MAILER_KEY')!)
    expect(host.textContent).not.toMatch(/ - | – | — |→/)
  })
})
