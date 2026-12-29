import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { AgentActivitySection } from './AgentActivitySection'
import { AgentOwnSecretsSection } from './AgentOwnSecretsSection'
import type { ChatAgentInfo } from './types'

/* obj 903028 — multiplayer phase 9: the Activity tab reads the agent's audit log
   with filters and "Show older"; the Secrets block lists names only and its form
   is write-only. Someone below manager (404) is told who reads it. */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = { slug: 'crew', name: 'Crew' } as unknown as ChatAgentInfo
let host: HTMLDivElement
let root: Root
let requests: { url: string; method: string; body: unknown }[] = []
let status = 200
let secrets: Array<{ name: string; source: string; workspace: string | null; updated_at: string | null }> = []

const entry = (id: number, event: string, extra: Record<string, unknown> = {}) => ({
  id, ts: `2026-12-1${id} 10:00:00`, workspace: 'ops', event,
  actor: { user_id: 4, name: 'jess', kind: 'person' }, acting_for: null, via: 'web', via_key_id: null, via_client_id: null,
  thread_id: null, message_id: null, detail: { level: 'member' }, ...extra,
})

const json = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  requests = []; status = 200; secrets = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method: init?.method ?? 'GET', body })
    if (status !== 200) return json({ error: 'No agent' }, status)
    if (url.includes('/agent-secrets')) {
      if (init?.method === 'PUT') secrets = [{ name: decodeURIComponent(url.split('/').pop()!), source: 'own', workspace: null, updated_at: null }]
      return json({ secrets })
    }
    if (url.includes('before_id=2')) {
      return json({ entries: [entry(1, 'message_sent', { via: 'mcp', actor: { user_id: 9, name: 'Grok Bot', kind: 'outside_agent' }, acting_for: { user_id: 4, name: 'jess' } })], next_before_id: null, events: [] })
    }
    return json({ entries: [entry(3, 'member_added'), entry(2, 'approval_granted')], next_before_id: 2, events: ['approval_granted', 'member_added', 'message_sent'] })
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

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve() }) }
const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label) as HTMLButtonElement | undefined

describe('AgentActivitySection', () => {
  it('lists the log, filters by event, and pages to older rows naming who an outside agent acted for', async () => {
    await act(async () => { root.render(<AgentActivitySection agent={AGENT} />) })
    await flush()
    expect(host.textContent).toContain('Member added')
    expect(host.textContent).toContain('level: member')
    const select = host.querySelector('[data-testid="agent-activity-filters"] select') as HTMLSelectElement
    expect(Array.from(select.options).map(o => o.textContent)).toEqual(['Everything', 'Approved', 'Member added', 'Message sent'])
    await act(async () => { button('Show older')!.click() })
    await flush()
    expect(requests.some(r => r.url.includes('before_id=2'))).toBe(true)
    expect(host.textContent).toContain('Grok Bot via MCP, acting for jess')
    expect(button('Show older')).toBeUndefined()
    await act(async () => {
      select.value = 'approval_granted'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(requests[requests.length - 1].url).toContain('event=approval_granted')
  })

  it('below manager is told who reads it', async () => {
    status = 404
    await act(async () => { root.render(<AgentActivitySection agent={AGENT} />) })
    await flush()
    expect(host.textContent).toContain('Only a manager or the owner')
  })
})

describe('AgentOwnSecretsSection', () => {
  it('saves a secret by name, clears the value, and lists names only', async () => {
    secrets = [{ name: 'SHARED_TOKEN', source: 'grant', workspace: 'ops', updated_at: null }]
    await act(async () => { root.render(<AgentOwnSecretsSection agent={AGENT} />) })
    await flush()
    expect(host.textContent).toContain('from Secret access · ops')
    const [name, value] = Array.from(host.querySelectorAll('[data-testid="agent-own-secrets"] input')) as HTMLInputElement[]
    expect(value.type).toBe('password')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      set.call(name, 'acme_key'); name.dispatchEvent(new Event('input', { bubbles: true }))
      set.call(value, 'sk_test_1'); value.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button('Save')!.click() })
    await flush()
    expect(requests.find(r => r.method === 'PUT')).toMatchObject({ body: { value: 'sk_test_1' } })
    expect(requests.find(r => r.method === 'PUT')!.url).toContain('/agent-secrets/ACME_KEY')
    expect(host.textContent).toContain('ACME_KEY')
    expect(host.textContent).not.toContain('sk_test_1')
    expect((host.querySelectorAll('[data-testid="agent-own-secrets"] input')[1] as HTMLInputElement).value).toBe('')
  })
})
