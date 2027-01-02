import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import { CHAT_REACTIONS } from '@operationkit/shared'

/* obj 905392 — the two actions on a chat message.

   Reactions: picking one shows it with a count of 1, a reload (a fresh mount
   that reads the server again) still shows it, and pressing it again clears it.
   A reaction never posts a message. Copy link: the clipboard gets the address
   of that exact message; opening that address scrolls to the message and marks
   it, for a recent message and for one far above the first page. Someone the
   server answers 404 sees no message and a plain notice. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 20) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const TOTAL = 260
const UP = CHAT_REACTIONS[0].emoji
const msg = (id: number) => ({
  id, role: id % 2 ? 'user' : 'assistant', content: `message number ${id}`, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-12-27 03:00:00',
})
type Reaction = { emoji: string; count: number; mine: boolean }
let all: ReturnType<typeof msg>[]
/** The server's stored reactions: they outlive an unmount, like a real reload. */
let stored: Record<string, Reaction[]>
let calls: { url: string; method: string; body?: string }[] = []
let scrolledTo: number[] = []
let clipboard: string[] = []
/** When true the server treats the caller as someone who cannot see this chat. */
let noAccess = false
let root: Root
let host: HTMLDivElement
let where = ''

function Where() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  return null
}

function mount(entry = '/chat/librarian') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <Where />
        <Routes>
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}
function unmount() {
  root.unmount()
  host.remove()
}

const row = (id: number) => host.querySelector(`[data-testid="threadable-message"][data-message-id="${id}"]`) as HTMLElement | null
const shownIds = () => [...host.querySelectorAll('[data-testid="threadable-message"]')].map(r => Number(r.getAttribute('data-message-id')))
const chips = (id: number) => [...(row(id)?.querySelectorAll('[data-testid="reaction-chip"]') ?? [])] as HTMLElement[]
const reactionsFor = (ids: number[]) => Object.fromEntries(ids.filter(id => stored[id]?.length).map(id => [String(id), stored[id]]))

beforeEach(async () => {
  calls = []
  scrolledTo = []
  clipboard = []
  stored = {}
  noAccess = false
  where = ''
  all = Array.from({ length: TOTAL }, (_, i) => msg(i + 1))
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolledTo.push(Number(this.getAttribute('data-message-id')))
  }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { clipboard.push(t) } } })
  const { setChatCacheScope } = await import('./chat-cache')
  setChatCacheScope(`test-${Math.random()}`)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    const reaction = url.match(/\/messages\/(\d+)\/reactions/)
    if (reaction) {
      const id = Number(reaction[1])
      const emoji = method === 'PUT' ? (JSON.parse(String(init?.body)) as { emoji: string }).emoji : new URL(url, 'http://x').searchParams.get('emoji')!
      const rest = (stored[id] ?? []).filter(r => r.emoji !== emoji)
      stored[id] = method === 'PUT' ? [...rest, { emoji, count: 1, mine: true }] : rest
      return json({ message_id: id, reactions: stored[id] })
    }
    const location = url.match(/\/messages\/(\d+)\/location$/)
    if (location) {
      const id = Number(location[1])
      if (noAccess || !all.some(m => m.id === id)) return json({ error: 'Message not found' }, 404)
      return json({ message_id: id, thread_id: null, parent_message_id: null })
    }
    if (url.includes('thread_id=')) return json({ messages: [], drafts: [], cards: [], turn: { running: false, queued: 0 } })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages') && method === 'GET') {
      // The server's contract (routes/agent-chat.ts): newest `limit` rows, the `limit`
      // rows before `before`, or (anchor) the page widened back to ten rows above the anchor.
      const q = new URL(url, 'http://x').searchParams
      let limit = Math.min(200, Number(q.get('limit')) || 200)
      const before = Number(q.get('before')) || 0
      const anchor = Number(q.get('anchor')) || 0
      const mine = noAccess ? [] : all
      if (anchor) {
        if (!mine.some(m => m.id === anchor)) return json({ error: 'Message not found' }, 404)
        limit = Math.max(limit, mine.filter(m => m.id >= anchor).length + 10)
      }
      const pool = before ? mine.filter(m => m.id < before) : mine
      const messages = pool.slice(-limit)
      const base = { messages, drafts: [], cards: [], followups: [], has_older: pool.length > limit, reactions: reactionsFor(messages.map(m => m.id)) }
      if (before) return json(base)
      return json({ ...base, turn: { running: false, queued: 0 }, reply_threads: {}, thread_activity: [] })
    }
    return json({})
  }))
})

afterEach(() => {
  unmount()
  vi.unstubAllGlobals()
})

describe('emoji reactions on a message', () => {
  it('add shows a count of 1, it survives a reload, and removing it clears it', async () => {
    await mount()
    await settle()
    expect(chips(258).length).toBe(0)
    ;(row(258)!.querySelector('[data-testid="reaction-add"]') as HTMLElement).click()
    await settle(2)
    const options = [...row(258)!.querySelectorAll('[data-testid="reaction-option"]')] as HTMLElement[]
    // A small fixed set, straight from the shared list.
    expect(options.map(o => o.getAttribute('data-emoji'))).toEqual(CHAT_REACTIONS.map(r => r.emoji))
    options[0].click()
    await settle()
    expect(chips(258).map(c => [c.getAttribute('data-emoji'), c.getAttribute('data-count'), c.getAttribute('aria-pressed')])).toEqual([[UP, '1', 'true']])
    expect(chips(258)[0].textContent).toContain('1')
    expect(calls.filter(c => c.method === 'PUT').map(c => [c.url, c.body])).toEqual([['/api/agent-chat/agents/librarian/messages/258/reactions', JSON.stringify({ emoji: UP })]])

    // Reload: a fresh page with an empty cache reads the server again.
    unmount()
    const { setChatCacheScope } = await import('./chat-cache')
    setChatCacheScope(`reload-${Math.random()}`)
    await mount()
    await settle()
    expect(chips(258).map(c => [c.getAttribute('data-emoji'), c.getAttribute('data-count')])).toEqual([[UP, '1']])
    expect(chips(257).length).toBe(0)

    // Pressing your own reaction takes it back.
    chips(258)[0].click()
    await settle()
    expect(chips(258).length).toBe(0)
    expect(calls.some(c => c.method === 'DELETE' && c.url === `/api/agent-chat/agents/librarian/messages/258/reactions?emoji=${encodeURIComponent(UP)}`)).toBe(true)
    expect(stored[258]).toEqual([])
  })

  it('a reaction sends no message to the bot', async () => {
    await mount()
    await settle()
    ;(row(260)!.querySelector('[data-testid="reaction-add"]') as HTMLElement).click()
    await settle(2)
    ;(row(260)!.querySelector('[data-testid="reaction-option"]') as HTMLElement).click()
    await settle()
    expect(chips(260).length).toBe(1)
    // The only write is the reaction itself: nothing is posted to the conversation.
    expect(calls.filter(c => c.method === 'POST' && c.url.includes('/messages'))).toEqual([])
    expect(calls.filter(c => c.method === 'PUT').length).toBe(1)
    expect(host.querySelector('[data-testid="bot-working"]')).toBeNull()
    expect(shownIds().length).toBe(50)
  })
})

describe('Copy link on a message', () => {
  it('puts the address of that exact message on the clipboard', async () => {
    await mount()
    await settle()
    ;(row(255)!.querySelector('[data-testid="message-copy-link"]') as HTMLElement).click()
    await settle()
    expect(clipboard).toEqual([`${window.location.origin}/chat/librarian?message=255`])
  })

  it('opening the link to a recent message scrolls to it and marks it briefly', async () => {
    await mount('/chat/librarian?message=255')
    await settle()
    expect(row(255)).not.toBeNull()
    expect(scrolledTo).toEqual([255])
    expect(row(255)!.getAttribute('data-highlighted')).toBe('true')
    expect(host.querySelectorAll('[data-highlighted="true"]').length).toBe(1)
    // Already on the first page: no extra read was needed.
    expect(calls.some(c => c.url.includes('anchor='))).toBe(false)
    // The link is used up, so a later reload opens the chat normally.
    expect(where).toBe('/chat/librarian')
    await new Promise(r => setTimeout(r, 2700))
    expect(row(255)!.getAttribute('data-highlighted')).toBeNull()
  })

  it('opening the link to a message older than the first page loads it, scrolls to it and marks it', async () => {
    await mount('/chat/librarian?message=20')
    await settle(40)
    // The first page alone (211..260) does not hold message 20.
    expect(calls.some(c => c.url === '/api/agent-chat/agents/librarian/messages/20/location')).toBe(true)
    expect(calls.some(c => c.url === '/api/agent-chat/agents/librarian/messages?limit=50&anchor=20')).toBe(true)
    expect(row(20)).not.toBeNull()
    expect(row(20)!.textContent).toContain('message number 20')
    expect(scrolledTo).toEqual([20])
    expect(row(20)!.getAttribute('data-highlighted')).toBe('true')
    // One unbroken run from the context above the message down to the newest.
    const ids = shownIds()
    expect(ids[0]).toBe(10)
    expect(ids[ids.length - 1]).toBe(260)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(where).toBe('/chat/librarian')
  })

  it('someone who cannot see the chat gets no message, only a notice', async () => {
    noAccess = true
    await mount('/chat/librarian?message=20')
    await settle(40)
    expect(shownIds()).toEqual([])
    expect(host.textContent).not.toContain('message number 20')
    expect(scrolledTo).toEqual([])
    expect(host.textContent).toContain('That message is not available')
  })
})
