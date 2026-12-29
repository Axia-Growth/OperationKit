import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { AgentIdentitySection, postManifest } from './AgentIdentitySection'
import type { ChatAgentInfo } from './types'

/* obj 903028 — multiplayer phase 6: the Identity tab. A Team agent's manager
   saves the mailbox address (PUT …/identity/email), then Connect asks the
   server for the Google sign-in URL. A Private agent is told to share it first;
   someone below manager (404) is told who sets it up. */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = { slug: 'crew', name: 'Crew' } as unknown as ChatAgentInfo

let host: HTMLDivElement
let root: Root
let team = true
let saved: string | null = null
let ghLogin: string | null = null
let status = 200
let requests: { url: string; method: string; body: unknown }[] = []
const assign = vi.fn()

const identity = () => ({
  enabled: true, team, identity_email: saved, allowed_domains: ['example.com'], google_configured: true,
  google: { connected: false, email: null, matches: false, last_error: null, last_refreshed_at: null, connected_at: null },
  checks: [
    { key: 'address', ok: saved ? true : null, detail: saved ? `Mailbox ${saved}` : 'No mailbox address yet' },
    { key: 'google', ok: null, detail: 'Not connected yet' },
  ],
  github: {
    connected: !!ghLogin, kind: ghLogin ? 'pat' : null, app_id: null, installed: !!ghLogin, login: ghLogin, email: null, token_type: null, last4: ghLogin ? '0001' : null, last_validated_at: null, repos: null, expires_at: null,
    checks: [{ key: 'github', ok: ghLogin ? true : null, detail: ghLogin ? `Commits as ${ghLogin}` : 'No GitHub account yet' }],
  },
})

const json = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  team = true; saved = null; ghLogin = null; status = 200; requests = []
  assign.mockReset()
  vi.stubGlobal('location', { ...window.location, assign })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method: init?.method ?? 'GET', body })
    if (status !== 200) return json({ error: 'No agent' }, status)
    if (url.endsWith('/identity/email')) { saved = body.email; return json(identity()) }
    if (url.endsWith('/identity/github') && init?.method === 'PUT') { ghLogin = body.expected_login; return json(identity()) }
    if (url.endsWith('/github/app/created')) return json({ ...identity(), install_url: 'https://github.com/apps/example-crew/installations/new?state=s2' })
    if (url.endsWith('/google/connect')) return json({ auth_url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' })
    return json(identity())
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

describe('AgentIdentitySection', () => {
  it('saves the mailbox address, then Connect goes to Google sign-in', async () => {
    await act(async () => { root.render(<AgentIdentitySection agent={AGENT} />) })
    await flush()
    expect(button('Connect Google')).toBeUndefined()
    const input = host.querySelector('[data-testid="agent-identity-email"] input') as HTMLInputElement
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input, 'ai@example.com')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button('Save address')!.click() })
    await flush()
    expect(requests.find(r => r.method === 'PUT')).toMatchObject({ body: { email: 'ai@example.com' } })
    expect(host.querySelector('[data-testid="agent-identity-checks"]')?.textContent).toContain('Mailbox ai@example.com')
    await act(async () => { button('Connect Google')!.click() })
    await flush()
    expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1')
  })

  it('a Private agent is told to share it first; below manager is told who sets it up', async () => {
    team = false
    await act(async () => { root.render(<AgentIdentitySection agent={AGENT} />) })
    await flush()
    expect(host.textContent).toContain('A Private agent uses its owner')
    expect(host.querySelector('[data-testid="agent-identity-email"]')).toBeNull()
    act(() => root.unmount())
    root = createRoot(host)
    status = 404
    await act(async () => { root.render(<AgentIdentitySection agent={AGENT} />) })
    await flush()
    expect(host.textContent).toContain('Only a manager or the owner')
  })

  it('phase 8: saves the GitHub machine account token and clears the field', async () => {
    await act(async () => { root.render(<AgentIdentitySection agent={AGENT} />) })
    await flush()
    const box = host.querySelector('[data-testid="agent-identity-github"]') as HTMLElement
    expect(box.textContent).toContain('No GitHub account yet')
    const [login, token] = Array.from(box.querySelectorAll('input')) as HTMLInputElement[]
    expect(token.type).toBe('password')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      set.call(login, 'example-ai-bot'); login.dispatchEvent(new Event('input', { bubbles: true }))
      set.call(token, 'github_pat_TEST'); token.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button('Save token')!.click() })
    await flush()
    expect(requests.find(r => r.method === 'PUT' && r.url.endsWith('/identity/github'))).toMatchObject({ body: { token: 'github_pat_TEST', expected_login: 'example-ai-bot' } })
    expect(box.textContent).toContain('Commits as example-ai-bot')
    expect((box.querySelectorAll('input')[1] as HTMLInputElement).value).toBe('')
    expect(button('Run GitHub checks')).toBeDefined()
  })

  it('phase 8 option B: back from GitHub with a code, it finishes with the server, opens the install page and tidies the URL', async () => {
    window.history.replaceState(null, '', '/chat/crew?view=setup&gh_app_code=c1&gh_app_state=s1')
    vi.stubGlobal('location', { ...window.location, assign, search: '?view=setup&gh_app_code=c1&gh_app_state=s1', pathname: '/chat/crew' })
    await act(async () => { root.render(<AgentIdentitySection agent={AGENT} />) })
    await flush()
    expect(requests.find(r => r.url.endsWith('/github/app/created'))).toMatchObject({ method: 'POST', body: { code: 'c1', state: 's1' } })
    expect(assign).toHaveBeenCalledWith('https://github.com/apps/example-crew/installations/new?state=s2')
    expect(window.history.state).toBeNull()
    expect(document.location.search).toBe('?view=setup')
  })

  it('postManifest only ever posts to github.com', () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    postManifest('https://evil.example/apps/new', { name: 'x' })
    expect(submit).not.toHaveBeenCalled()
    postManifest('https://github.com/organizations/your-org/settings/apps/new?state=s', { name: 'x' })
    expect(submit).toHaveBeenCalledTimes(1)
    const f = document.querySelector('form[action^="https://github.com/"]') as HTMLFormElement
    expect((f.querySelector('input[name="manifest"]') as HTMLInputElement).value).toBe('{"name":"x"}')
    f.remove()
    submit.mockRestore()
  })
})
