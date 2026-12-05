// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

/* obj 902222 — a bot's Loops tab (docs/design/LOOPS.md §9.2): a fourth tab
   after Chat / Work / Activity, only while loops are on. The same entries as
   the org feed, filtered to owner_bot=<slug> (the server orders those by the
   bot's own last activity), the same status strip counted for that bot only,
   and "Helping on" below. The Work tab stays. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin' }, loading: false }),
}))
vi.mock('../../lib/optional-pages', () => ({ HAS_CHAT_PAGE: true }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

import { resetLoopsEnabledForTest } from '../loops/loops-api'

async function settle(n = 14) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const agent = (slug: string, name: string) => ({
  slug, name, file_name: name, description: `${name} description`, avatar: name.slice(0, 2).toUpperCase(), colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null, version: null, author: 'Test', source: 'file',
  answered_by: { id: 'demo', model: 'scripted' },
})
const agents = [agent('cto', 'CTO'), agent('legal', 'Legal')]
const counts = { needs_you: 0, working: 2, queued: 0, review: 0, done: 5, cancelled: 0, total: 7 }
const row = (id: number, owner: string, p: Record<string, unknown> = {}) => ({
  id, ref: `L-${id}`, url: `https://x/loops/${id}`, workspace: 'ops', title: `Loop ${id}`, goal: `Goal ${id}`, state: 'open',
  display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null, owner_bot: owner, helpers: [],
  requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', card_counts: counts, open_decisions: 0, latest_update: null,
  last_activity_at: '2026-12-04 10:00:00', last_bot_activity_at: '2026-12-03 10:00:00', created_at: '2026-12-01 10:00:00',
  updated_at: '2026-12-04 10:00:00', completed_at: null, closed_at: null, ...p,
})
const SUMMARY = {
  workspace: null, counts: { needs_you: 1, stuck: 0, working: 2, review: 1, closed: 3, dropped: 0 }, needs_person: 2, active: 4, truncated: false,
  // obj 902315: the per-bot split the bot list reads (CTO owns these 4; Legal only closed ones).
  by_owner: { cto: { active: 4, needs_you: 1, review: 1, closed: 1 }, legal: { active: 0, needs_you: 0, review: 0, closed: 2 } },
}

let calls: string[] = []
let loopsOff = false
let root: Root
let host: HTMLDivElement
let location = ''

function LocationProbe() {
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}

async function mount(path: string, workspace?: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/chat/:slug" element={<AgentChatPage workspace={workspace} />} />
      </Routes>
    </MemoryRouter>,
  )
  await settle()
}

const tabs = () => [...host.querySelectorAll<HTMLElement>('[data-testid="bot-view-tabs"] [role="tab"]')]
const tab = (name: string) => tabs().find(t => (t.textContent ?? '').startsWith(name))
const params = (u: string) => new URL(`http://x${u}`).searchParams

beforeEach(() => {
  calls = []
  loopsOff = false
  resetLoopsEnabledForTest()
  vi.stubGlobal('WebSocket', class { close() {} send() {} readyState = 0 })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url)
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/loops/status') return json({ enabled: !loopsOff })
    if (url.startsWith('/api/loops') && loopsOff) return json({ error: 'off', code: 'loops_disabled' }, 403)
    if (url === '/api/agent-chat/agents') return json({ agents, demo: false, providers: { demo: true }, default_provider: null })
    if (url === '/api/agent-chat/sidebar') return json({ sections: [], bots: {}, max_pins: 12, max_sections: 20 })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) return json({ messages: [], drafts: [], cards: [] })
    if (url.startsWith('/api/loops/summary')) return json(SUMMARY)
    if (url.startsWith('/api/loops?')) {
      const p = params(url)
      if (p.get('owner_bot') === 'cto') return json({ loops: [row(21, 'cto', { title: 'Ship the importer' }), row(20, 'cto', { title: 'Vendor pick' })], next_before: null })
      if (p.get('helper_bot') === 'cto') return json({ loops: [row(30, 'legal', { title: 'Contract review', helpers: ['cto'] })], next_before: null })
      return json({ loops: [], next_before: null })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe("bot page Loops tab (obj 902222)", () => {
  it('is the tab after Chat (Chat · Loops · Runs, obj 902315), counting the bot\'s active loops', async () => {
    await mount('/chat/cto')
    expect(tabs().map(t => (t.textContent ?? '').replace(/\d+$/, ''))).toEqual(['Chat', 'Loops', 'Runs'])
    expect(tab('Loops')!.textContent).toBe('Loops4')
    expect(calls).toContain('/api/loops/summary?owner_bot=cto')
  })

  it('is not there while loops are switched off, and ?view=loops falls back to the chat', async () => {
    loopsOff = true
    await mount('/chat/cto?view=loops')
    expect(tab('Loops')).toBeUndefined()
    expect(tab('Chat')!.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('[data-testid="bot-loops-tab"]')).toBeNull()
    // No 403 on the bot page while loops are off: only the always-200 status probe goes out.
    expect(calls.filter(u => u.startsWith('/api/loops')).every(u => u === '/api/loops/status')).toBe(true)
  })

  it('lists the loops this bot owns (owner_bot=<slug>) with the strip for this bot, then "Helping on"', async () => {
    await mount('/chat/cto?view=loops', 'ops')
    const pane = host.querySelector('[data-testid="bot-loops-tab"]') as HTMLElement
    expect(pane).not.toBeNull()
    const owned = calls.filter(u => u.startsWith('/api/loops?') && params(u).get('owner_bot') === 'cto')
    expect(owned.length).toBeGreaterThan(0)
    expect(params(owned[0]).get('workspace')).toBe('ops')
    expect(params(owned[0]).get('status')).toBe('active')
    expect(calls).toContain('/api/loops/summary?workspace=ops&owner_bot=cto')
    // Same entries as the org feed; the owner is not repeated on its own tab.
    const ownedEntries = [...pane.querySelectorAll('section[aria-labelledby="bot-loops-owned"] [data-testid="loop-entry"]')]
    expect(ownedEntries.map(e => e.getAttribute('data-loop'))).toEqual(['21', '20'])
    expect(ownedEntries[0].querySelector('[data-testid="loop-owner"]')).toBeNull()
    // Strip counts for this bot.
    const strip = pane.querySelector('[data-testid="loop-status-strip"]') as HTMLElement
    expect([...strip.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Needs you2', 'Waiting for review1', 'Stuck0', 'Working2', 'Closed'])
    // Helping on: another bot's loop, with its owner shown.
    const helping = pane.querySelector('[data-testid="bot-loops-helping"]') as HTMLElement
    expect(helping.textContent).toContain('Helping on')
    expect(helping.querySelector('[data-testid="loop-entry"]')!.getAttribute('data-loop')).toBe('30')
    expect(helping.querySelector('[data-testid="loop-owner"]')!.textContent).toBe('Legal')
  })

  it('a strip tap filters this bot\'s loops; the Runs tab is still there', async () => {
    await mount('/chat/cto?view=loops')
    const stuck = host.querySelector('[data-testid="bot-loops-tab"] [data-strip="stuck"]') as HTMLButtonElement
    stuck.click()
    await settle()
    const last = calls.filter(u => u.startsWith('/api/loops?') && params(u).get('owner_bot') === 'cto').at(-1)!
    expect(params(last).get('status')).toBe('stuck')
    expect(tab('Runs')).toBeDefined()
  })

  it('picking the tab puts ?view=loops in the URL', async () => {
    await mount('/chat/cto')
    tab('Loops')!.click()
    await settle()
    expect(location).toBe('/chat/cto?view=loops')
  })
})

describe('bot list loop labels and header (obj 902315, Operator\'s comment 2)', () => {
  it('each bot row shows its loop count instead of "Working": needs you wins, then loops, then all closed', async () => {
    await mount('/chat/cto')
    const label = (slug: string) => host.querySelector(`li[data-bot="${slug}"] [data-testid="bot-loop-label"]`) as HTMLElement
    expect(label('cto').textContent).toBe('1 needs you')
    expect(label('cto').getAttribute('data-tone')).toBe('needs')
    expect(label('legal').textContent).toBe('All loops closed')
    expect(host.querySelector('li[data-bot="cto"] [data-testid="bot-live-line"]')).toBeNull()
    // One request for the whole list, not one per bot.
    expect(calls).toContain('/api/loops/summary')
  })

  it('the chat header says "4 loops · 1 needs you · 1 ready for review"', async () => {
    await mount('/chat/cto')
    expect(host.querySelector('[data-testid="bot-header-loops"]')!.textContent).toContain('4 loops · 1 needs you · 1 ready for review')
  })

  it('with loops switched off the rows have no loop label', async () => {
    loopsOff = true
    await mount('/chat/cto')
    expect(host.querySelector('[data-testid="bot-loop-label"]')).toBeNull()
    expect(host.querySelector('[data-testid="bot-header-loops"]')).toBeNull()
  })
})
