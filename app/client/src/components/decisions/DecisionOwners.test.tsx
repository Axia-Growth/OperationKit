import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { DecisionView } from '@operationkit/shared'
import { DecisionOwnerChips, DecisionOwnersPanel } from './DecisionOwners'
import { NeedsYouPage } from './NeedsYouPage'
import { render, click, cleanup } from '../../test/render'
import { resetLoopsEnabledForTest } from '../loops/loops-api'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, logout: () => {} }),
}))

/* obj 904837 — Decision inbox phase 1/3: the "Decision owners" panel (edit the
   per-workspace ownership map), the owner / Escalated chips on queued
   decisions, and the admin "Mine / All" toggle on Needs you. */

type Req = { url: string; method: string; body: Record<string, unknown> | null }
let requests: Req[] = []
let ownersStatus = 200
let queueBody: Record<string, unknown> = { items: [], count: 0, cleared: 0 }

const OWNERS = {
  enabled: true,
  can_toggle: true,
  workspace: 'ops',
  routes: [
    { id: 7, match_type: 'kind', match_value: 'direction', owner_user_id: 2, owner_name: 'sam', escalate_after_hours: 4, escalate_to_user_id: 3, escalate_to_name: 'ana' },
    { id: 8, match_type: 'kind', match_value: 'money', owner_user_id: 2, owner_name: 'sam', escalate_after_hours: null, escalate_to_user_id: null, escalate_to_name: null },
  ],
  kinds: ['money', 'legal', 'direction', 'sign_in', 'destructive', 'deploy'],
  categories: ['deploy', 'outbound_message', 'timing', 'other'],
  floor: { kinds: ['money', 'legal', 'deploy', 'destructive'], categories: ['deploy', 'outbound_message'], admin_user_id: 3, admin_name: 'ana' },
  people: [
    { id: 1, username: 'operator', role: 'admin', workspace_role: null },
    { id: 2, username: 'sam', role: 'member', workspace_role: 'member' },
    { id: 3, username: 'ana', role: 'member', workspace_role: 'admin' },
  ],
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  resetLoopsEnabledForTest()
  requests = []
  ownersStatus = 200
  queueBody = { items: [], count: 0, cleared: 0 }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    if (r.url.includes('/decisions/owner-routes')) {
      if (r.method === 'GET') return ownersStatus === 200 ? json(200, OWNERS) : json(ownersStatus, { error: 'no' })
      if (r.url.includes('/enabled')) return json(200, { enabled: false })
      return json(200, { ok: true, route: {} })
    }
    if (r.url.includes('/decisions/queue/count')) return json(200, { count: 0, ids: [] })
    if (/\/decisions\/queue(\?|$)/.test(r.url)) return json(200, queueBody)
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const button = (root: ParentNode, label: string | RegExp) =>
  [...root.querySelectorAll('button')].find(b => (typeof label === 'string' ? b.textContent?.trim() === label : label.test(b.textContent ?? ''))) ?? null

async function choose(el: HTMLSelectElement | HTMLInputElement | null, value: string) {
  if (!el) throw new Error('no field')
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

describe('DecisionOwnersPanel', () => {
  it('lists the owners, marks delegated floor kinds, and saves a new owner with escalation', async () => {
    const { container } = await render(<DecisionOwnersPanel workspace="ops" />)
    await wait()
    const panel = container.querySelector('[data-testid="decision-owners"]')!
    expect(panel.querySelector('[data-testid="decision-owners-state"]')?.textContent).toBe('On')
    await click(button(panel, /Decision owners/))
    const rows = [...container.querySelectorAll('[data-testid="decision-owner-route"]')]
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toMatch(/direction\s*sam/)
    expect(rows[0].textContent).toMatch(/After 4 h unanswered: ana/)
    expect(rows[1].textContent).toMatch(/money\s*sam\(delegated from the admin\)/)
    expect(container.textContent).toMatch(/go to the workspace admin \(ana\)/)

    await choose(container.querySelector('select[aria-label="Decision kind or category"]'), 'category:timing')
    await choose(container.querySelector('select[aria-label="Owner"]'), '3')
    await choose(container.querySelector('input[aria-label="Escalate after hours"]'), '6')
    await choose(container.querySelector('select[aria-label="Escalate to"]'), '1')
    await click(button(container, 'Save owner'))
    await wait()
    const put = requests.find(r => r.method === 'PUT' && r.url.endsWith('/decisions/owner-routes?workspace=ops'))
    expect(put?.body).toEqual({ match_type: 'category', match_value: 'timing', owner_user_id: 3, escalate_after_hours: 6, escalate_to_user_id: 1 })
  })

  it('removes a row and flips the install switch', async () => {
    const { container } = await render(<DecisionOwnersPanel workspace="ops" />)
    await wait()
    await click(button(container, /Decision owners/))
    await click(button(container.querySelector('[data-route-id="8"]')!, 'Remove'))
    await wait()
    expect(requests.some(r => r.method === 'DELETE' && r.url.endsWith('/decisions/owner-routes?workspace=ops&id=8'))).toBe(true)
    await click(container.querySelector('[data-testid="decision-owners-toggle"]'))
    await wait()
    const toggle = requests.find(r => r.url.endsWith('/decisions/owner-routes/enabled'))
    expect(toggle).toMatchObject({ method: 'PUT', body: { enabled: false } })
  })

  it('is not shown without one workspace, or to someone who is not its admin', async () => {
    const none = await render(<DecisionOwnersPanel />)
    await wait()
    expect(none.container.querySelector('[data-testid="decision-owners"]')).toBeNull()
    ownersStatus = 403
    const denied = await render(<DecisionOwnersPanel workspace="ops" />)
    await wait()
    expect(denied.container.querySelector('[data-testid="decision-owners"]')).toBeNull()
  })
})

describe('DecisionOwnerChips', () => {
  const owner = (over: Partial<NonNullable<DecisionView['owner']>> = {}) => ({ owner: { user_id: 2, username: 'sam', source: 'route', assigned_at: '2026-12-20 10:00:00', escalated_at: null, ...over } })

  it('shows the owner, "Yours" for the viewer, Escalated once escalated, nothing without an owner', async () => {
    const a = await render(<DecisionOwnerChips decision={owner()} viewerId={1} />)
    expect(a.container.querySelector('[data-testid="decision-owner-chip"]')?.textContent).toBe('Owner: sam')
    expect(a.container.querySelector('[data-testid="decision-escalated-chip"]')).toBeNull()
    const b = await render(<DecisionOwnerChips decision={owner({ escalated_at: '2026-12-20 14:00:00', source: 'escalated' })} viewerId={2} />)
    expect(b.container.querySelector('[data-testid="decision-owner-chip"]')?.textContent).toBe('Yours')
    expect(b.container.querySelector('[data-testid="decision-escalated-chip"]')?.textContent).toBe('Escalated')
    const c = await render(<DecisionOwnerChips decision={{}} />)
    expect(c.container.textContent).toBe('')
  })
})

describe('Needs you with decision routing', () => {
  function queued(id: number, owner?: NonNullable<DecisionView['owner']>) {
    return {
      decision: {
        id, objective_id: 900 + id, workspace: 'ops', agent_slug: 'outreach', source: 'bot', state: 'open', incomplete: false, flags: [],
        briefing: { context: 'Context.', question: `Question ${id}?`, options: [{ key: 'A', label: 'Yes', pros: [], cons: [], next: '' }, { key: 'B', label: 'No', pros: [], cons: [], next: '' }], recommended: 'A', recommended_why: '' },
        raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
        created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', ...(owner ? { owner } : {}),
      },
      card: { id: 900 + id, title: `Card ${id}`, status: 'working', workspace: 'ops', project: null, bot: 'outreach', bot_name: 'Outreach' },
      urgency: 'running',
    }
  }

  it('routing off: no toggle and no chips (the old page)', async () => {
    queueBody = { items: [queued(1)], count: 1, cleared: 0 }
    const { container } = await render(<MemoryRouter><NeedsYouPage pollMs={60_000} /></MemoryRouter>)
    await wait()
    expect(container.querySelector('[data-testid="owner-scope-toggle"]')).toBeNull()
    expect(container.querySelector('[data-testid="decision-owner-chip"]')).toBeNull()
  })

  it('routing on: the admin gets Mine / All, and items carry owner + Escalated chips', async () => {
    queueBody = {
      items: [queued(1, { user_id: 1, username: 'operator', source: 'floor', assigned_at: null, escalated_at: null }), queued(2, { user_id: 1, username: 'operator', source: 'escalated', assigned_at: null, escalated_at: '2026-12-20 12:00:00' })],
      count: 2,
      cleared: 0,
      owner_routing: { enabled: true, scope: 'mine' },
    }
    const { container } = await render(<MemoryRouter><NeedsYouPage pollMs={60_000} /></MemoryRouter>)
    await wait()
    const toggle = container.querySelector('[data-testid="owner-scope-toggle"]')!
    expect(toggle).toBeTruthy()
    expect(button(toggle, 'Mine')?.getAttribute('aria-pressed')).toBe('true')
    expect([...container.querySelectorAll('[data-testid="decision-owner-chip"]')].map(c => c.textContent)).toEqual(['Yours', 'Yours'])
    expect(container.querySelectorAll('[data-testid="decision-escalated-chip"]')).toHaveLength(1)
    await click(button(toggle, 'All'))
    await wait()
    expect(requests.some(r => r.url.endsWith('/decisions/queue?owner=all'))).toBe(true)
    expect(button(container.querySelector('[data-testid="owner-scope-toggle"]')!, 'All')?.getAttribute('aria-pressed')).toBe('true')
  })
})
