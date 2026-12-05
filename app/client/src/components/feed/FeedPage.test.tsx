// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

/* obj 902316 — the Feed page (Calm redesign 8/9). Drives the REAL page against
   a stubbed fetch, so the query strings it sends are the ones
   GET /api/loops/feed accepts (routes/loops.ts 400s on any other param).

   Proves: loops off = no feed request; the first load asks for ONE page only;
   pinned decision loops sit on top with Review; the rest are grouped open →
   ready to close → closed with Operator's chip colours and a goal line; the next
   page loads when the end scrolls into view (IntersectionObserver) and a
   repeated loop is dropped; skeleton, error + retry, "all caught up", empty
   state; filters send only supported params. */

vi.mock('../../lib/optional-pages', () => ({ HAS_CHAT_PAGE: true }))
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

import { resetLoopsEnabledForTest } from '../loops/loops-api'

const counts = (total = 0) => ({ needs_you: 0, working: total, queued: 0, review: 0, done: 0, cancelled: 0, total })
const row = (id: number, p: Record<string, unknown> = {}) => ({
  id, ref: `L-${id}`, url: `https://x/loops/${id}`, workspace: 'ops', title: `Loop ${id}`, goal: `Goal of loop ${id}`,
  state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null,
  owner_bot: 'okit-dev', helpers: [], requested_by: { id: 2, username: 'dana' }, origin_kind: 'chat',
  card_counts: counts(3), open_decisions: 0, latest_update: null,
  last_activity_at: '2026-12-04T10:00:00Z', last_bot_activity_at: null,
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-04T10:00:00Z', completed_at: null, closed_at: null,
  group: 'active', ...p,
})
const PINNED = [
  row(30, {
    title: 'Pricing page refresh', goal: 'Raise Pro to $59 for new customers', display_status: 'needs_you', status_label: 'Needs you',
    open_decisions: 1, decision: { id: 7, question: 'Approve the pricing change?', created_at: '2026-12-04T09:00:00Z' }, group: undefined,
  }),
]
const PAGE1 = {
  pinned: PINNED,
  pinned_total: 1,
  loops: [
    row(21, { title: 'December outbound sequence', latest_update: { id: 1, at: '2026-12-04T09:00:00Z', actor_type: 'bot', actor: 'okit-dev', kind: 'update', body: 'Drafted step 2\nmore' } }),
    row(17, { title: 'PR chores, end to end', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', group: 'review' }),
  ],
  next_cursor: 'c1',
  limit: 20,
}
const PAGE2 = {
  pinned: null,
  pinned_total: null,
  loops: [
    row(17, { title: 'PR chores, end to end', state: 'review', display_status: 'review', group: 'review' }), // repeated: dropped
    row(9, { title: 'Mobile composer fix', state: 'closed', display_status: 'closed', status_label: 'Closed', group: 'closed', goal: 'Stop the message box overflowing' }),
  ],
  next_cursor: null,
  limit: 20,
}
const agent = (slug: string, name: string) => ({ slug, name, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue' })

let calls: string[] = []
let disabled = false
let feedAnswer: (url: string) => Response | Promise<Response>
let root: Root
let host: HTMLDivElement
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })

/** A controllable IntersectionObserver: `intersect()` tells every live observer its target is visible. */
let observers: Array<{ cb: IntersectionObserverCallback; el: Element | null; live: boolean }> = []
class FakeIO {
  rec: { cb: IntersectionObserverCallback; el: Element | null; live: boolean }
  constructor(cb: IntersectionObserverCallback) { this.rec = { cb, el: null, live: true }; observers.push(this.rec) }
  observe(el: Element) { this.rec.el = el }
  disconnect() { this.rec.live = false }
  unobserve() {}
  takeRecords() { return [] }
}
function intersect() {
  for (const o of observers.filter(x => x.live && x.el)) {
    o.cb([{ isIntersecting: true, target: o.el! } as unknown as IntersectionObserverEntry], o as unknown as IntersectionObserver)
  }
}

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>
}

async function mount(workspace?: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { FeedPage } = await import('./FeedPage')
  flushSync(() => root.render(
    <MemoryRouter initialEntries={['/feed']}>
      <Routes>
        <Route path="/feed" element={<FeedPage workspace={workspace} />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  ))
  await settle()
}

const feedCalls = () => calls.filter(u => u.startsWith('/api/loops/feed'))
const params = (u: string) => new URL(`http://x${u}`).searchParams
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null
const $$ = (sel: string) => Array.from(host.querySelectorAll(sel)) as HTMLElement[]
const loopIds = () => $$('[data-testid="feed-loop"]').map(e => Number(e.dataset.loop))

beforeEach(() => {
  calls = []
  disabled = false
  observers = []
  resetLoopsEnabledForTest()
  vi.stubGlobal('IntersectionObserver', FakeIO)
  feedAnswer = url => json(params(url).get('cursor') ? PAGE2 : PAGE1)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url)
    if (url === '/api/loops/status') return json({ enabled: !disabled })
    if (url.startsWith('/api/loops') && disabled) return json({ error: 'off', code: 'loops_disabled' }, 403)
    if (url === '/api/agent-chat/agents') return json({ agents: [agent('okit-dev', 'Operation Kit'), agent('cto', 'Example CTO')] })
    if (url.startsWith('/api/loops/feed')) return feedAnswer(url)
    return json({})
  }))
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('Feed page (obj 902316)', () => {
  it('while loops are off it says so and asks for no feed at all', async () => {
    disabled = true
    await mount()
    expect(host.textContent).toContain('Loops are switched off on this install')
    expect(feedCalls()).toEqual([])
  })

  it('the first load asks for one page only: limit 20, no cursor, only supported params', async () => {
    await mount('ops')
    expect(feedCalls()).toHaveLength(1)
    const p = params(feedCalls()[0])
    expect(p.get('limit')).toBe('20')
    expect(p.get('cursor')).toBeNull()
    expect(p.get('workspace')).toBe('ops')
    for (const k of p.keys()) expect(['workspace', 'owner_bot', 'requested_by', 'cursor', 'limit']).toContain(k)
  })

  it('pins loops that need a decision on top, with the ask, the goal and Review', async () => {
    await mount()
    const pinned = $('[data-testid="feed-pinned"]')!
    expect(pinned.textContent).toContain('Needs a decision')
    const item = $('[data-testid="feed-pinned-item"]')!
    expect(item.dataset.loop).toBe('30')
    expect(item.textContent).toContain('Pricing page refresh')
    expect(item.querySelector('[data-testid="loop-goal"]')!.textContent).toBe('Goal: Raise Pro to $59 for new customers')
    expect(item.querySelector('[data-testid="feed-pinned-ask"]')!.textContent).toBe('Approve the pricing change?')
    expect(item.querySelector('[data-tone="needs"]')!.textContent).toContain('Needs you')
    // The pinned section comes before the list.
    const list = $('[data-testid="feed-list"]')!
    expect(pinned.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Review opens the loop, where the decision is answered.
    const review = Array.from(item.querySelectorAll('button')).find(b => b.textContent === 'Review')!
    review.click()
    await settle()
    expect($('[data-testid="where"]')!.textContent).toBe('/loops/30')
  })

  it('lists the rest grouped open → ready to close, with Operator\'s chip colours, a goal line and the meta line', async () => {
    await mount()
    expect(loopIds()).toEqual([21, 17])
    expect($$('[data-testid="feed-group"]').map(e => e.dataset.group)).toEqual(['active', 'review'])
    const open = $('[data-testid="feed-loop"][data-loop="21"]')!
    expect(open.querySelector('[data-tone="working"]')!.textContent).toContain('Working')
    expect(open.querySelector('[data-testid="loop-goal"]')!.textContent).toBe('Goal: Goal of loop 21')
    expect(open.textContent).toContain('Operation Kit · 3 cards · last: Drafted step 2 ·')
    const review = $('[data-testid="feed-loop"][data-loop="17"]')!
    // Violet "Ready for review", never the orange needs-you chip.
    expect(review.querySelector('[data-tone="review"]')!.textContent).toContain('Ready for review')
    expect(review.querySelector('[data-tone="needs"]')).toBeNull()
    expect(review.querySelector('a')!.getAttribute('href')).toBe('/loops/17')
    expect($('[data-testid="feed-end"]')).toBeNull()
  })

  it('loads the next page when the end scrolls into view, drops a repeated loop, then says all caught up', async () => {
    await mount()
    expect(feedCalls()).toHaveLength(1)
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
    expect(params(feedCalls()[1]).get('cursor')).toBe('c1')
    expect(loopIds()).toEqual([21, 17, 9])
    expect($$('[data-testid="feed-group"]').map(e => e.dataset.group)).toEqual(['active', 'review', 'closed'])
    expect($('[data-testid="feed-loop"][data-loop="9"] [data-tone="ok"]')!.textContent).toContain('Closed')
    expect($('[data-testid="feed-end"]')!.textContent).toContain('You are all caught up')
    // Nothing more to fetch: another intersection asks for nothing.
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
  })

  it('one page in flight at a time, however often the sentinel fires', async () => {
    let release!: () => void
    feedAnswer = url => params(url).get('cursor')
      ? new Promise<Response>(r => { release = () => r(json(PAGE2)) })
      : json(PAGE1)
    await mount()
    intersect()
    intersect()
    intersect()
    await settle()
    expect(feedCalls()).toHaveLength(2)
    expect($('[data-testid="feed-loading-more"]')).not.toBeNull()
    release()
    await settle()
    expect($('[data-testid="feed-loading-more"]')).toBeNull()
  })

  it('shows a skeleton while the first page is on its way', async () => {
    let release!: () => void
    feedAnswer = () => new Promise<Response>(r => { release = () => r(json(PAGE1)) })
    await mount()
    expect($('[data-testid="feed-loading"]')).not.toBeNull()
    expect($('[data-testid="feed-loop"]')).toBeNull()
    release()
    await settle()
    expect($('[data-testid="feed-loading"]')).toBeNull()
    expect(loopIds()).toEqual([21, 17])
  })

  it('a failed first page shows an error with Try again, which reloads', async () => {
    let fail = true
    feedAnswer = url => (fail ? json({ error: 'Server is busy' }, 500) : json(params(url).get('cursor') ? PAGE2 : PAGE1))
    await mount()
    const alert = $('[data-testid="feed-error"]')!
    expect(alert.textContent).toContain('Could not load the feed')
    fail = false
    Array.from(alert.querySelectorAll('button')).find(b => b.textContent === 'Try again')!.click()
    await settle()
    expect($('[data-testid="feed-error"]')).toBeNull()
    expect(loopIds()).toEqual([21, 17])
  })

  it('a failed later page keeps what is shown and offers Try again', async () => {
    let fail = true
    feedAnswer = url => (params(url).get('cursor') ? (fail ? json({ error: 'nope' }, 500) : json(PAGE2)) : json(PAGE1))
    await mount()
    intersect()
    await settle()
    expect(loopIds()).toEqual([21, 17])
    const alert = $('[data-testid="feed-more-error"]')!
    expect(alert.textContent).toContain('Could not load more loops')
    fail = false
    Array.from(alert.querySelectorAll('button')).find(b => b.textContent === 'Try again')!.click()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
  })

  it('an empty feed shows the empty state, not an empty list', async () => {
    feedAnswer = () => json({ pinned: [], pinned_total: 0, loops: [], next_cursor: null, limit: 20 })
    await mount()
    expect(host.textContent).toContain('No loops yet')
    expect($('[data-testid="feed-pinned"]')).toBeNull()
    expect($('[data-testid="feed-end"]')).toBeNull()
  })

  it('without IntersectionObserver a Show more button loads the next page', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    await mount()
    const more = $('[data-testid="feed-show-more"]') as HTMLButtonElement
    expect(more).not.toBeNull()
    more.click()
    await settle()
    expect(loopIds()).toEqual([21, 17, 9])
  })

  it('Mine asks for the person\'s own loops and starts again from the first page', async () => {
    await mount()
    const mine = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Mine')!
    mine.click()
    await settle()
    const last = params(feedCalls().at(-1)!)
    expect(last.get('requested_by')).toBe('me')
    expect(last.get('cursor')).toBeNull()
    expect(mine.getAttribute('aria-pressed')).toBe('true')
  })
})
