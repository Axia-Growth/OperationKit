import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 905146 — a long conversation opens on its newest page.

   The page asks for the newest 50 messages, shows them, and reads the page
   above only when the person scrolls to the top. obj 905391: there is no
   button for that any more; scrolling near the top reads the next page by
   itself, one request at a time, up to the first message. Asserted here: newest first, older on scroll, the place the
   person was reading is kept, a background re-read does not throw the older
   pages away, and the unread marker and "N replies" thread link still work. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 16) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const TOTAL = 260
const THREAD_ID = 77
/** The thread sits on a message of the newest page; it has one unread bot reply. */
const PARENT_ID = 250
const msg = (id: number) => ({
  id, role: id % 2 ? 'user' : 'assistant', content: `message number ${id}`, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-12-27 03:00:00',
})
let all: ReturnType<typeof msg>[]
let calls: { url: string; method: string }[] = []
let root: Root
let host: HTMLDivElement

function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={['/chat/librarian']}>
        <Routes>
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const list = () => host.querySelector('[data-testid="chat-message-list"]') as HTMLElement
const shownIds = () => [...host.querySelectorAll('[data-testid="threadable-message"]')].map(r => Number(r.getAttribute('data-message-id')))
const mainReads = () => calls.filter(c => c.method === 'GET' && /\/agents\/librarian\/messages(\?|$)/.test(c.url) && !c.url.includes('thread_id'))
const button = () => host.querySelector('[data-testid="load-older-messages"]')
const loading = () => host.querySelector('[data-testid="older-messages-loading"]')
const startMark = () => host.querySelector('[data-testid="conversation-start"]')
/** Older-page reads the server is answering right now, and the most there ever were at once. */
let inFlight = 0
let maxInFlight = 0
/** When set, an older-page read waits here until the test lets it go. */
let hold: Promise<void> | null = null
/** Scroll the list to its very top, the way a wheel, a finger or the Home key ends up doing. */
async function scrollToTop(el: HTMLElement) {
  el.scrollTop = 0
  el.dispatchEvent(new Event('scroll', { bubbles: true }))
  await settle()
}

/** jsdom has no layout: give the list a height that grows with its rows, so scroll maths is real. */
function fakeLayout() {
  const el = list()
  let top = 0
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => shownIds().length * 40 })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v } })
  return el
}

beforeEach(async () => {
  calls = []
  inFlight = 0
  maxInFlight = 0
  hold = null
  all = Array.from({ length: TOTAL }, (_, i) => msg(i + 1))
  const { setChatCacheScope } = await import('./chat-cache')
  setChatCacheScope(`test-${Math.random()}`)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    const open = url.match(/\/messages\/(\d+)\/thread$/)
    if (open && method === 'POST') {
      const parent = all.find(m => m.id === Number(open[1]))
      return json({ thread: { id: THREAD_ID, title: 'Thread', pinned: false, archived: false, last_active_at: null, created_at: '', updated_at: '', message_count: 2, parent_message_id: parent!.id }, parent, drafts: [], cards: [] })
    }
    if (url.includes('thread_id=')) return json({ messages: [], drafts: [], cards: [], turn: { running: false, queued: 0 } })
    if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
    if (url.includes('/messages') && method === 'GET') {
      // The server's contract (routes/agent-chat.ts): newest `limit` rows, or the `limit` rows before `before`.
      const q = new URL(url, 'http://x').searchParams
      const limit = Math.min(200, Number(q.get('limit')) || 200)
      const before = Number(q.get('before')) || 0
      const pool = before ? all.filter(m => m.id < before) : all
      const messages = pool.slice(-limit)
      const base = { messages, drafts: [], cards: [], followups: [], has_older: pool.length > limit }
      if (before) {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (hold) await hold
        else await new Promise(r => setTimeout(r, 0))
        inFlight--
        return json(base)
      }
      return json({
        ...base,
        turn: { running: false, queued: 0 },
        reply_threads: { [PARENT_ID]: { thread_id: THREAD_ID, reply_count: 2, last_reply_at: '2026-12-27 03:10:00', unread_count: 1 } },
        thread_activity: [{
          thread_id: THREAD_ID, parent_message_id: PARENT_ID, parent_role: 'assistant', parent_preview: 'message number 250',
          reply_count: 2, unread_count: 1, last_reply: { id: 900, role: 'assistant', preview: 'a reply you have not read', created_at: '2026-12-27 03:10:00' },
        }],
      })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

describe('a long conversation opens on its newest page', () => {
  it('asks for the newest 50 only and shows them, newest at the bottom', async () => {
    await mount()
    await settle()
    const reads = mainReads()
    expect(reads.length).toBeGreaterThan(0)
    for (const r of reads) expect(r.url).toBe('/api/agent-chat/agents/librarian/messages?limit=50')
    const ids = shownIds()
    expect(ids.length).toBe(50)
    expect(ids[0]).toBe(211)
    expect(ids[ids.length - 1]).toBe(260)
    expect(list().textContent).not.toContain('message number 210')
    // obj 905391: no button to press, and no "start" marker while there is more above.
    expect(button()).toBeNull()
    expect(host.textContent).not.toContain('Show earlier messages')
    expect(startMark()).toBeNull()
  })

  it('reads the page above when the person scrolls to the top, and keeps their place', async () => {
    await mount()
    await settle()
    const el = fakeLayout()
    // Reading the oldest loaded message: 2000px of rows, scrolled to the top.
    el.scrollTop = 0
    const fromEndBefore = el.scrollHeight - el.scrollTop
    el.dispatchEvent(new Event('scroll', { bubbles: true }))
    await settle()
    expect(calls.some(c => c.url === '/api/agent-chat/agents/librarian/messages?limit=50&before=211')).toBe(true)
    const ids = shownIds()
    expect(ids.length).toBe(100)
    expect(ids[0]).toBe(161)
    expect(ids[ids.length - 1]).toBe(260)
    // Ids stay in order with no duplicates.
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
    // Scroll position: the same row is still under the person's eyes (same distance from the end), not a jump to the newest.
    expect(el.scrollHeight - el.scrollTop).toBe(fromEndBefore)
    expect(el.scrollTop).toBe(50 * 40)
  })

  it('[c1][c3][c4] scrolling to the top again and again reaches the first message with no button, no duplicate and no gap', async () => {
    await mount()
    await settle()
    const el = fakeLayout()
    for (let i = 0; i < 12 && shownIds()[0] !== 1; i++) {
      expect(button()).toBeNull()
      await scrollToTop(el)
    }
    const ids = shownIds()
    // Every message from the first to the last, each exactly once, in order.
    expect(ids).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1))
    // Each page was asked for once, with the oldest id on screen as the cursor.
    expect(calls.filter(c => c.url.includes('before=')).map(c => c.url.split('before=')[1])).toEqual(['211', '161', '111', '61', '11'])
    expect(maxInFlight).toBe(1)
    // The start is marked plainly, and scrolling up again asks for nothing more.
    expect(startMark()!.textContent).toBe('Start of the conversation')
    expect(loading()).toBeNull()
    const asked = calls.length
    await scrollToTop(el)
    expect(calls.length).toBe(asked)
    expect(button()).toBeNull()
  // obj 905392: five pages and 260 rows in one test; on the slow public-tree runner this sat near the 5s default.
  }, 20_000)

  it('[c3] only one page is asked for at a time, however many scroll events arrive, and a loading line shows meanwhile', async () => {
    await mount()
    await settle()
    const el = fakeLayout()
    let release!: () => void
    hold = new Promise<void>(r => { release = r })
    for (let i = 0; i < 6; i++) await scrollToTop(el)
    expect(calls.filter(c => c.url.includes('before=')).length).toBe(1)
    expect(inFlight).toBe(1)
    expect(loading()!.textContent).toContain('Loading earlier messages')
    expect(shownIds().length).toBe(50)
    hold = null
    release()
    await settle()
    expect(loading()).toBeNull()
    expect(maxInFlight).toBe(1)
    const ids = shownIds()
    expect(ids.length).toBe(100)
    expect(new Set(ids).size).toBe(100)
  })

  it('[c2] keeps the place the person moved to while the page was on its way', async () => {
    await mount()
    await settle()
    const el = fakeLayout()
    let release!: () => void
    hold = new Promise<void>(r => { release = r })
    await scrollToTop(el)
    // They scroll back down a little before the page lands: message 213 is now at the top of the view.
    el.scrollTop = 80
    el.dispatchEvent(new Event('scroll', { bubbles: true }))
    await settle()
    hold = null
    release()
    await settle()
    expect(shownIds().length).toBe(100)
    // 50 rows (2000px) were added above; the same row is at the top of the view.
    expect(el.scrollTop).toBe(2000 + 80)
  })

  it('a first page too short to scroll reads the pages above by itself until the list can scroll', async () => {
    await mount()
    await settle()
    const el = list()
    let top = 0
    // Rows of 4px: 50 of them (200px) do not fill the 400px list, 150 do.
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => shownIds().length * 4 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, shownIds().length * 4 - 400)) } })
    await scrollToTop(el)
    await settle(40)
    expect(shownIds().length).toBeGreaterThanOrEqual(150)
    expect(new Set(shownIds()).size).toBe(shownIds().length)
    expect(maxInFlight).toBe(1)
  })

  it('a failed read shows no endless retry: the next scroll to the top asks again', async () => {
    await mount()
    await settle()
    const el = fakeLayout()
    const real = globalThis.fetch
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (fail && url.includes('before=')) { calls.push({ url, method: 'GET' }); return new Response('{"error":"down"}', { status: 500, headers: { 'Content-Type': 'application/json' } }) }
      return real(url, init)
    }))
    await scrollToTop(el)
    await settle(30)
    expect(calls.filter(c => c.url.includes('before=')).length).toBe(1)
    expect(shownIds().length).toBe(50)
    expect(loading()).toBeNull()
    fail = false
    await scrollToTop(el)
    expect(shownIds().length).toBe(100)
  })

  it('the list takes keyboard focus, so Page Up and Home can scroll it', async () => {
    await mount()
    await settle()
    expect(list().tabIndex).toBe(0)
    expect(list().getAttribute('aria-label')).toBe('Conversation')
  })

  it('a background re-read of the newest page keeps the older pages already loaded and adds the new message', async () => {
    await mount()
    await settle()
    await scrollToTop(fakeLayout())
    expect(shownIds().length).toBe(100)
    all.push(msg(261))
    const { fetchInto, fetchMessages, messagesKey } = await import('./chat-cache')
    await fetchInto(messagesKey('librarian', null), () => fetchMessages('librarian', null))
    await settle()
    const ids = shownIds()
    expect(ids[0]).toBe(161)
    expect(ids[ids.length - 1]).toBe(261)
    expect(ids.length).toBe(101)
    // Still more above: no start marker yet.
    expect(startMark()).toBeNull()
  })

  it('unread markers and thread replies still work on the newest page and after loading older ones', async () => {
    await mount()
    await settle()
    const check = () => {
      const row = host.querySelector(`[data-testid="threadable-message"][data-message-id="${PARENT_ID}"]`) as HTMLElement
      const link = row.querySelector('[data-testid="thread-replies-link"]') as HTMLElement
      expect(link.textContent).toContain('2 replies')
      expect(row.querySelector('[data-testid="thread-replies-unread"]')).not.toBeNull()
      const activity = host.querySelector('[data-testid="thread-activity-row"]') as HTMLElement
      expect(activity.querySelector('[data-testid="thread-activity-unread"]')).not.toBeNull()
      expect(activity.textContent).toContain('a reply you have not read')
      return link
    }
    check()
    await scrollToTop(fakeLayout())
    expect(shownIds().length).toBe(100)
    const link = check()
    // The thread still opens from its "N replies" link: its own lane is read by id, whole.
    link.click()
    await settle()
    expect(calls.some(c => c.method === 'GET' && c.url === `/api/agent-chat/agents/librarian/messages?thread_id=${THREAD_ID}`)).toBe(true)
    expect(host.querySelector('[data-testid="reply-thread-panel"]')).not.toBeNull()
  })
})
