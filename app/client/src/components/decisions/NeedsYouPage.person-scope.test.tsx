import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { NeedsYouPage } from './NeedsYouPage'
import { NeedsYouBadge } from './NeedsYouBadge'
import { resetNeedsYouStoreForTests } from './needsYouStore'
import { render, click, cleanup } from '../../test/render'
import { resetLoopsEnabledForTest } from '../loops/loops-api'

/* obj 905148 — Needs you belongs to the signed-in person.
     c2  an install admin sees Mine / All, it opens on Mine, and All lists
         other people's decisions with the person's name on each.
     c3  a member sees no Mine / All.
     c4  the sidebar badge count is the Mine list's item count, also while the
         page shows All. */

let viewer: { id: number; username: string; role: 'admin' | 'member'; workspaces: string[] } = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: viewer, logout: () => {} }),
}))

type Person = { user_id: number; username: string; source: string } | null
type Req = { url: string; method: string }
let requests: Req[] = []

function queued(id: number, person: Person) {
  return {
    decision: {
      id, objective_id: 900 + id, workspace: 'your-org', agent_slug: 'outreach', source: 'bot', state: 'open', incomplete: false, flags: [],
      briefing: { context: 'Context.', question: `Question ${id}?`, options: [{ key: 'A', label: 'Yes', pros: [], cons: [], next: '' }, { key: 'B', label: 'No', pros: [], cons: [], next: '' }], recommended: 'A', recommended_why: '' },
      raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
      created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00',
    },
    card: { id: 900 + id, title: `Card ${id}`, status: 'working', workspace: 'your-org', project: null, bot: 'outreach', bot_name: 'Outreach' },
    urgency: 'running',
    person,
  }
}

const OPERATOR: Person = { user_id: 1, username: 'operator', source: 'started' }
const CASEY: Person = { user_id: 2, username: 'casey', source: 'assigned' }
// What the server answers (services/decision-person-scope.ts): Operator's Mine = his own + Unassigned.
const MINE = [queued(1, OPERATOR), queued(2, null)]
const ALL = [queued(1, OPERATOR), queued(2, null), queued(2220, CASEY)]
const AVAS = [queued(2220, CASEY)]

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function countBody(items: Array<{ decision: { id: number } }>) {
  const ids = items.map(i => i.decision.id)
  return {
    workspace: null, total: ids.length, parts: { decisions: ids.length, cards: 0, goals: 0 },
    split: { by_bot: {}, other: { decisions: ids.length, cards: 0, goals: 0 } },
    count: ids.length, ids, by_bot: {}, other: ids.length, bot_of: {}, decisions_count: ids.length, decisions_by_bot: {},
    blockers_count: 0, blockers_by_bot: {}, blockers_other: 0,
    breakdown: { decisions: ids.length, access_needs: 0, card_blockers: 0, loop_blockers: 0 },
  }
}

beforeEach(() => {
  resetLoopsEnabledForTest()
  resetNeedsYouStoreForTests()
  requests = []
  viewer = { id: 1, username: 'operator', role: 'admin', workspaces: [] }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET' }
    requests.push(r)
    const admin = viewer.role === 'admin'
    const wantsAll = /[?&]owner=all/.test(r.url)
    // The server ignores owner=all for a member.
    const scope = admin && wantsAll ? 'all' : 'mine'
    const items = admin ? (scope === 'all' ? ALL : MINE) : AVAS
    if (r.url.includes('/decisions/queue/count') || r.url.includes('/needs-you/count')) return json(200, countBody(items))
    if (r.url.includes('/decisions/queue/blockers')) return json(200, { cards: [], loops: [], access_needs: [], access_needs_count: 0, count: 0 })
    if (/\/decisions\/queue(\?|$)/.test(r.url)) return json(200, { items, count: items.length, cleared: 0, owner_scope: { scope, can_filter: admin } })
    return json(404, { error: 'not mocked' })
  }))
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const wait = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)) })
const button = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null
const rows = (root: ParentNode) => [...root.querySelectorAll('[data-testid="home-decisions"] [data-testid="decision-item"]')]
const chips = (root: ParentNode) => [...root.querySelectorAll('[data-testid="decision-person-chip"]')].map(c => c.textContent)
const badgeCount = (root: ParentNode) => Number(root.querySelector('[data-testid="needs-you-badge"]')?.getAttribute('data-count'))

function Screen() {
  return (
    <MemoryRouter>
      <NeedsYouBadge pollMs={60_000} />
      <NeedsYouPage pollMs={60_000} />
    </MemoryRouter>
  )
}

describe('Needs you is scoped to the signed-in person (obj 905148)', () => {
  it('c2: an install admin gets Mine / All, opening on Mine', async () => {
    const { container } = await render(<Screen />)
    await wait()
    const toggle = container.querySelector('[data-testid="owner-scope-toggle"]')!
    expect(toggle).toBeTruthy()
    expect(toggle.getAttribute('data-scope')).toBe('mine')
    expect(button(toggle, 'Mine')?.getAttribute('aria-pressed')).toBe('true')
    expect(button(toggle, 'All')?.getAttribute('aria-pressed')).toBe('false')
    // The first read asked for no other scope: the server default is Mine.
    expect(requests.find(r => /\/decisions\/queue(\?|$)/.test(r.url))?.url).not.toContain('owner=all')
    expect(rows(container)).toHaveLength(2)
    expect(container.textContent).not.toContain('Question 2220?')
    // Under Mine only a row that is not the admin's own is labelled: the Unassigned one.
    expect(chips(container)).toEqual(['Unassigned'])
  })

  it('c2: All lists other people’s decisions with the person’s name on each', async () => {
    const { container } = await render(<Screen />)
    await wait()
    await click(button(container.querySelector('[data-testid="owner-scope-toggle"]')!, 'All'))
    await wait()
    expect(requests.some(r => /\/decisions\/queue\?owner=all$/.test(r.url))).toBe(true)
    const toggle = container.querySelector('[data-testid="owner-scope-toggle"]')!
    expect(toggle.getAttribute('data-scope')).toBe('all')
    expect(button(toggle, 'All')?.getAttribute('aria-pressed')).toBe('true')
    expect(rows(container)).toHaveLength(3)
    expect(container.textContent).toContain('Question 2220?')
    expect(chips(container)).toEqual(['Yours', 'Unassigned', 'casey'])
  })

  it('c3: a member sees no Mine / All and no person labels', async () => {
    viewer = { id: 2, username: 'casey', role: 'member', workspaces: ['your-org'] }
    const { container } = await render(<Screen />)
    await wait()
    expect(container.querySelector('[data-testid="owner-scope-toggle"]')).toBeNull()
    expect(button(container, 'Mine')).toBeNull()
    expect(button(container, 'All')).toBeNull()
    expect(chips(container)).toEqual([])
    expect(rows(container)).toHaveLength(1)
    expect(requests.every(r => !r.url.includes('owner=all'))).toBe(true)
  })

  it('c4: the badge count is the Mine list’s item count, and stays Mine while the page shows All', async () => {
    const { container } = await render(<Screen />)
    await wait()
    expect(badgeCount(container)).toBe(rows(container).length)
    expect(badgeCount(container)).toBe(2)
    await click(button(container.querySelector('[data-testid="owner-scope-toggle"]')!, 'All'))
    await wait()
    expect(rows(container)).toHaveLength(3)
    // The badge never asks for All: it is the person's own count on every screen.
    expect(badgeCount(container)).toBe(2)
    expect(requests.filter(r => r.url.includes('/queue/count') || r.url.includes('/needs-you/count')).every(r => !r.url.includes('owner=all'))).toBe(true)
  })
})
