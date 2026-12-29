import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 904930 — chat noise, on the real Bots page.
   - an account-switch notice ("Seat 4 reached its usage limit, so this reply
     moved to Seat 8") is not rendered in the conversation; a real failure is
   - the tool actions of one bot turn render as ONE expandable line
   - a failed action is counted on that line and stays visible while folded
   - a row the person acts on (here: an attached image) is never folded */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}
if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = (() => ({ cancel() {}, finish() {}, pause() {}, play() {}, finished: Promise.resolve(), onfinish: null })) as unknown as typeof Element.prototype.animate
}
if (typeof globalThis.IntersectionObserver === 'undefined') {
  ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

async function settle(n = 20) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const BOT = {
  slug: 'dev', name: 'Operation Kit Dev', description: 'Setup help.', avatar: 'OK', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}

interface Row { id: number; role: string; content: string; provider: string | null; model: null; tool_name: string | null; meta: unknown; images: unknown[]; created_at: string }
let nextId: number
const row = (role: string, content: string, extra: Partial<Row> = {}): Row =>
  ({ id: nextId++, role, content, provider: role === 'assistant' ? 'demo' : null, model: null, tool_name: null, meta: null, images: [], created_at: '2026-12-22 10:00:00', ...extra })
const tool = (content: string, tool_name: string, meta: unknown = { ok: true }, extra: Partial<Row> = {}) => row('tool', content, { tool_name, meta, ...extra })

const NOTICE = 'Seat 4 reached its usage limit, so this reply moved to Seat 8. Nothing was run twice.'
const ALL_LIMITED = 'All 3 Claude accounts are at their usage limit. The first one resets at 9:00 PM EST (in about 38 minutes).'

let main: Row[]
let root: Root
let host: HTMLDivElement

function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={['/chat/dev']}>
        <Routes>
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const list = () => host.querySelector('[data-testid="chat-message-list"]') as HTMLElement
const folds = () => [...list().querySelectorAll('[data-testid="folded-actions"]')] as HTMLElement[]
const toggle = (fold: HTMLElement) => fold.querySelector('button[aria-expanded]') as HTMLButtonElement

beforeEach(async () => {
  nextId = 1
  main = []
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false })))
  const { setChatCacheScope } = await import('./chat-cache')
  setChatCacheScope(`noise-${Math.random()}`)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    if (url.startsWith('/api/agent-chat/sidebar')) {
      return json({ sections: [], max_pins: 12, max_sections: 20, bots: { dev: { pinned: false, pin_position: 0, section_id: null, hidden: false, marked_unread: false, unread_count: 0, thread_unread_count: 0, unread: false, last_message: null } } })
    }
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages')) return json({ messages: main, drafts: [], cards: [], turn: { running: false, queued: 0 }, reply_threads: {}, thread_activity: [] })
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('account-switch notices stay out of the conversation (obj 904930)', () => {
  it('the notice is not rendered; the answer it belonged to is', async () => {
    main = [row('user', 'hello'), row('error', NOTICE, { meta: { kind: 'seat_moved', seat_to: 'Seat 8', seat_from: ['Seat 4'] } }), row('assistant', 'Hi there.')]
    await mount()
    await settle()
    expect(list().textContent).toContain('Hi there.')
    expect(list().textContent).not.toContain('reached its usage limit')
    expect(list().textContent).not.toContain('moved to Seat 8')
    expect(list().querySelector('[data-testid="seat-moved-line"]')).toBeNull()
    expect(list().querySelector('[role="alert"]')).toBeNull()
  })

  it('a real failure the person must act on is still shown, as an alert, in plain words', async () => {
    main = [row('user', 'hello'), row('error', NOTICE, { meta: { kind: 'seat_moved' } }), row('error', ALL_LIMITED)]
    await mount()
    await settle()
    const alerts = [...list().querySelectorAll('[role="alert"]')]
    expect(alerts).toHaveLength(1)
    expect(alerts[0].textContent).toContain("Couldn't answer.")
    expect(alerts[0].textContent).toContain('All 3 Claude accounts are at their usage limit.')
    expect(list().textContent).not.toContain('moved to Seat 8')
  })
})

describe('the tool actions of one turn sit behind one expandable line (obj 904930)', () => {
  const turn = () => [
    row('user', 'file the five fixes'),
    tool('Created card #12: Fix the queue', 'create_objective', { ok: true, objective_id: 12 }),
    tool('Restarted card #9', 'restart_objective'),
    tool('Posted an update on card #9', 'post_update'),
    tool('Saved journal', 'write_journal'),
    tool('Read card #12', 'get_objective'),
    row('assistant', 'All five are filed.'),
  ]

  it('five actions render as one line that opens to the full list', async () => {
    main = turn()
    await mount()
    await settle()
    expect(folds()).toHaveLength(1)
    const fold = folds()[0]
    expect(toggle(fold).textContent).toBe('5 actions')
    expect(toggle(fold).getAttribute('aria-expanded')).toBe('false')
    // Folded: none of the five lines is on screen; the question and the answer are.
    expect(list().textContent).not.toContain('Restarted card #9')
    expect(list().textContent).not.toContain('Saved journal')
    expect(list().textContent).toContain('file the five fixes')
    expect(list().textContent).toContain('All five are filed.')

    flushSync(() => toggle(fold).click())
    await settle(4)
    expect(toggle(fold).getAttribute('aria-expanded')).toBe('true')
    const open = fold.querySelector('[data-testid="folded-actions-list"]')!
    for (const line of ['Created card #12: Fix the queue', 'Restarted card #9', 'Posted an update on card #9', 'Saved journal', 'Read card #12']) {
      expect(open.textContent).toContain(line)
    }

    flushSync(() => toggle(fold).click())
    await settle(4)
    expect(list().textContent).not.toContain('Saved journal')
  })

  it('a failed action is counted on the line and stays visible while folded', async () => {
    const rows = turn()
    rows.splice(3, 0, tool('Tool failed: card #99 does not exist', 'get_objective', { ok: false }))
    main = rows
    await mount()
    await settle()
    const fold = folds()[0]
    expect(toggle(fold).textContent).toBe('6 actions · 1 failed')
    expect(fold.querySelector('[data-testid="folded-actions-failed"]')!.textContent).toContain('1 failed')
    expect(toggle(fold).getAttribute('aria-expanded')).toBe('false')
    // Still folded, and the failure itself is readable.
    expect(fold.querySelector('[data-testid="folded-actions-failures"]')!.textContent).toContain('Tool failed: card #99 does not exist')
    expect(list().textContent).not.toContain('Saved journal')
  })

  it('a row the person acts on is not folded, and a notice does not split the turn', async () => {
    main = [
      row('user', 'show me'),
      tool('Read card #1', 'get_objective'),
      row('error', NOTICE, { meta: { kind: 'seat_moved' } }),
      tool('Attached the chart', 'attach_image', { ok: true }, { images: [{ id: 7, name: 'chart.png', media_type: 'image/png', size: 10, url: '/api/agent-chat/images/7' }] }),
      tool('Posted an update', 'post_update'),
      row('assistant', 'Here it is.'),
    ]
    await mount()
    await settle()
    expect(folds()).toHaveLength(1)
    expect(toggle(folds()[0]).textContent).toBe('2 actions')
    // The image row is outside the fold and on screen without expanding anything.
    expect(folds()[0].textContent).not.toContain('Attached the chart')
    expect(list().textContent).toContain('Attached the chart')
    expect(list().querySelector('img')).not.toBeNull()
    expect(list().textContent).not.toContain('moved to Seat 8')
  })

  it('a single action in a turn is left as its own line', async () => {
    main = [row('user', 'read it'), tool('Read card #1', 'get_objective'), row('assistant', 'Read.')]
    await mount()
    await settle()
    expect(folds()).toHaveLength(0)
    expect(list().textContent).toContain('Read card #1')
  })
})

describe('a saved file shows a plain label, never its internal path (obj 904930)', () => {
  const PATH = 'workspaces/operationkit/bots/operation-kit-dev/journal.md'

  it('a lone save reads "Saved journal"; the path is only behind Details', async () => {
    main = [row('user', 'note that'), tool(`Saved ${PATH}`, 'write_doc'), row('assistant', 'Noted.')]
    await mount()
    await settle()
    expect(list().querySelector('[data-testid="saved-doc-label"]')!.textContent).toBe('Saved journal')
    expect(list().textContent).not.toContain(PATH)
    expect(list().textContent).not.toContain('workspaces/')

    const details = [...list().querySelectorAll('button[aria-expanded]')].find(b => b.textContent === 'Details') as HTMLButtonElement
    flushSync(() => details.click())
    await settle(4)
    expect(list().querySelector('[data-testid="saved-doc-path"]')!.textContent).toBe(PATH)
  })

  it('inside a folded turn the path is not rendered, folded or opened, until Details is pressed', async () => {
    main = [
      row('user', 'wrap up'),
      tool('Read card #12', 'get_objective'),
      tool(`Saved ${PATH}`, 'write_doc'),
      tool('Saved workspaces/operationkit/decisions/2026-12-22-chat-noise.md (2 value(s) redacted)', 'write_doc'),
      row('assistant', 'Wrapped up.'),
    ]
    await mount()
    await settle()
    const fold = folds()[0]
    expect(toggle(fold).textContent).toBe('3 actions')
    expect(list().textContent).not.toContain('workspaces/')

    flushSync(() => toggle(fold).click())
    await settle(4)
    const labels = [...fold.querySelectorAll('[data-testid="saved-doc-label"]')].map(e => e.textContent)
    expect(labels).toEqual(['Saved journal', 'Saved a decision note (2 value(s) redacted)'])
    expect(list().textContent).not.toContain('workspaces/')
  })

  it('a save that failed keeps its own words: the reason is what the person needs', async () => {
    main = [row('user', 'save'), tool(`Tool failed: ${PATH} is outside this agent's folders`, 'write_doc', { ok: false }), row('assistant', 'I could not save it.')]
    await mount()
    await settle()
    expect(list().querySelector('[data-testid="saved-doc-label"]')).toBeNull()
    expect(list().textContent).toContain('is outside this agent')
  })
})

describe('a chat opened by its address loads its messages beside the agent list (obj 904930)', () => {
  it('the messages request goes out before the agent list has answered', async () => {
    main = [row('user', 'hello'), row('assistant', 'Hi there.')]
    const asked: string[] = []
    let answerAgents: () => void = () => {}
    const agentsHeld = new Promise<void>(r => { answerAgents = r })
    const stubbed = globalThis.fetch as unknown as (url: string) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(url)
      if (url === '/api/agent-chat/agents') await agentsHeld
      return stubbed(url)
    }))
    await mount()
    await settle()
    // The list has not answered yet: the page is still on its loading skeleton…
    expect(host.querySelector('[aria-label="Loading agents"]')).not.toBeNull()
    // …and the open chat's messages were already asked for.
    expect(asked).toContain('/api/agent-chat/agents/dev/messages?limit=50')

    answerAgents()
    await settle()
    expect(list().textContent).toContain('Hi there.')
  })
})
