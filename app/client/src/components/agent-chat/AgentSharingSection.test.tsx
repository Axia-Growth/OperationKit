import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { AgentSharingSection } from './AgentSharingSection'
import type { ChatAgentInfo } from './types'

/* obj 903028 — multiplayer phase 3: the Sharing tab. A Private agent's owner sees
   "Make it a Team agent", is shown what turns visible first, then confirms
   (PUT visibility team). A Team agent lists members with level pickers. */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = { slug: 'crew', name: 'Crew' } as unknown as ChatAgentInfo

let host: HTMLDivElement
let root: Root
let visibility: 'private' | 'team' = 'private'
let requests: { url: string; method: string; body: unknown }[] = []

const members = () => ({
  enabled: true, visibility, level: 'owner', owner_user_id: 2, approval_policy: 'any_member',
  member_count: visibility === 'team' ? 1 : 0, owner_name: 'operator', can_administer: true,
  members: visibility === 'team' ? [{ user_id: 4, username: 'jess', level: 'member', can_approve: true, granted_at: '' }] : [],
})

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  visibility = 'private'
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method: init?.method ?? 'GET', body })
    if (url.includes('/visibility/preview')) return json({ messages: 12, threads: 2, people: 3 })
    if (url.includes('/members/candidates')) return json({ candidates: [{ user_id: 5, username: 'sam' }] })
    if (url.endsWith('/visibility') && init?.method === 'PUT') { visibility = body.visibility; return json(members()) }
    return json(members())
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

describe('AgentSharingSection', () => {
  it('shows what turns visible before making a Private agent Team', async () => {
    await act(async () => { root.render(<AgentSharingSection agent={AGENT} />) })
    await flush()
    expect(host.querySelector('[data-testid="agent-sharing-badge"]')?.textContent).toBe('Private')
    await act(async () => { button('Make it a Team agent')!.click() })
    await flush()
    expect(host.querySelector('[data-testid="agent-sharing-promote"]')?.textContent).toContain('12 messages in 2 threads, from 3 people')
    expect(requests.some(r => r.method === 'PUT')).toBe(false)
    await act(async () => { button('Make it Team')!.click() })
    await flush()
    expect(requests.find(r => r.method === 'PUT')).toMatchObject({ body: { visibility: 'team' } })
    expect(host.querySelector('[data-testid="agent-sharing-badge"]')?.textContent).toBe('Team')
    expect(host.querySelector('[data-testid="agent-sharing-members"]')?.textContent).toContain('jess')
    expect(host.querySelector('[data-testid="agent-sharing-invite"]')?.textContent).toContain('sam')
  })
})
