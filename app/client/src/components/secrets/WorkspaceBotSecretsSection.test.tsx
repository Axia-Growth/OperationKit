import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { WorkspaceBotSecretsSection, type WorkspaceSecretAccessOverview } from './WorkspaceBotSecretsSection'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ORGS = [
  { slug: 'growth', name: 'Growth' },
  { slug: 'ops', name: 'Ops' },
]

let host: HTMLDivElement
let root: Root
let requests: Array<{ url: string; method: string; body: any }> = []

function overview(over: Partial<WorkspaceSecretAccessOverview> = {}): WorkspaceSecretAccessOverview {
  return {
    workspace: 'growth',
    secret_count: 5,
    needs_host: [{ name: 'CUSTOM_VENDOR_KEY', suggestions: [] }],
    bots: [
      { slug: 'cto-bot', name: 'CTO Bot', all_secrets: { enabled: false, mode: 'read', is_default: false }, full_access_here: false, usable_count: 1, total_count: 5 },
      { slug: 'gtm-bot', name: 'GTM Bot', all_secrets: { enabled: true, mode: 'write', is_default: true }, full_access_here: false, usable_count: 4, total_count: 5 },
      { slug: 'ops-dev', name: 'Ops Dev', all_secrets: { enabled: true, mode: 'write', is_default: true }, full_access_here: true, secrets_switch: { enabled: false, is_default: false }, usable_count: 0, total_count: 5 },
    ],
    ...over,
  }
}

beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method, body })
    if (method === 'POST' && url.includes('/secret-access/grant-all')) {
      const slugs: string[] | undefined = body?.slugs
      const granted = slugs ?? ['cto-bot', 'gtm-bot']
      return new Response(JSON.stringify({
        result: {
          workspace: 'growth',
          mode: body?.mode ?? 'write',
          granted,
          already_enabled: [],
          skipped_switched_off: slugs ? [] : ['ops-dev'],
          hosts_confirmed: [],
          secret_count: 5,
        },
        workspace_secret_access: overview({
          bots: [
            { slug: 'cto-bot', name: 'CTO Bot', all_secrets: { enabled: true, mode: body?.mode ?? 'write', is_default: false }, full_access_here: false, usable_count: 4, total_count: 5 },
            { slug: 'gtm-bot', name: 'GTM Bot', all_secrets: { enabled: true, mode: body?.mode ?? 'write', is_default: false }, full_access_here: false, usable_count: 4, total_count: 5 },
            { slug: 'ops-dev', name: 'Ops Dev', all_secrets: { enabled: true, mode: 'write', is_default: true }, full_access_here: true, secrets_switch: { enabled: false, is_default: false }, usable_count: 0, total_count: 5 },
          ],
        }),
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ workspace_secret_access: overview() }), { status: 200, headers: { 'content-type': 'application/json' } })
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

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const q = <T extends HTMLElement>(sel: string) => host.querySelector<T>(sel)!
const click = async (el: HTMLElement) => { await act(async () => { el.click() }); await flush() }

describe('WorkspaceBotSecretsSection (obj 902736)', () => {
  it('loads workspace bot overview and grants all secrets to every bot in one click', async () => {
    await act(async () => { root.render(<WorkspaceBotSecretsSection organizations={ORGS} />) })
    await flush()

    expect(requests.map(r => `${r.method} ${r.url}`)).toContain('GET /api/agent-chat/workspaces/growth/secret-access')
    // obj 902855: the same section carries the one secret access table for the workspace.
    expect(requests.map(r => `${r.method} ${r.url}`)).toContain('GET /api/agent-chat/workspaces/growth/secret-matrix')
    expect(q('[data-testid="workspace-bot-secrets-summary"]').textContent).toContain('5 workspace secrets · 1/2 bots enabled')
    expect(q('[data-testid="workspace-bot-secrets-needs-host"]').textContent).toContain('CUSTOM_VENDOR_KEY')

    await click(q('[data-testid="grant-all-workspace-bots"]'))
    const post = requests.find(r => r.method === 'POST')!
    expect(post).toMatchObject({ url: '/api/agent-chat/workspaces/growth/secret-access/grant-all', body: { mode: 'write' } })
    expect(q('[data-testid="workspace-bot-secrets-note"]').textContent).toContain('granted (read and write) to 2 bots')
    expect(q('[data-testid="workspace-bot-secrets-note"]').textContent).toContain('1 skipped (secret access is switched off for them)')
    expect(q('[data-testid="workspace-bot-secrets-summary"]').textContent).toContain('2/2 bots enabled')
  })

  it('has no agent list of its own: each agent is a row of the table, which is where one agent is changed (obj 902858)', async () => {
    await act(async () => { root.render(<WorkspaceBotSecretsSection organizations={ORGS} />) })
    await flush()
    expect(host.querySelector('[data-testid="workspace-bot-secrets-list"]')).toBeNull()
    expect(host.querySelector('[data-testid="grant-all-bot-cto-bot"]')).toBeNull()
    expect(host.querySelector('[data-testid="secret-access-matrix"]')).not.toBeNull()
    expect(q('[data-testid="workspace-bot-secrets-needs-host"]').textContent).toContain('press its cell in the table below')
  })
})
