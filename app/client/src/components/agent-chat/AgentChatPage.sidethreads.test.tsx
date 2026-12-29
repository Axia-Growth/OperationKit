import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import { openHeaderMenu, pickHeaderMenuItem } from './botHeaderTestUtils'

/* obj 900370 — side threads / concurrent task lanes, on the screen.

   The server-side proofs live in the two Vitest suites under
   app/server/src (isolation, concurrency, "main unchanged"). What is asserted
   HERE is the thing only the page can get wrong: that every request it makes
   carries the lane it is looking at. A Clear in a side thread that posted to the
   bare /messages URL would wipe the MAIN conversation — the page, not the
   server, is the only place that bug can live, so it is asserted directly.

   obj 902441: side threads are no longer a tab row. The main conversation is
   the page; each side thread shows inline as "N replies" and opens in the
   thread pane (?thread=<id>), where its own Rename / Clear / Close live. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0))
}

/** Wait for a rendered outcome instead of a fixed tick count: under CI load a
   navigation (setParams) can commit after a fixed settle() has run out. */
async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  expect(ok(), 'rendered').toBe(true)
}

const BOT = {
  slug: 'librarian', name: 'Librarian', description: 'Keeps the notes.', avatar: 'LI', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}

const thread = (id: number, title: string) => ({
  id, title, pinned: false, archived: false, last_active_at: null,
  created_at: '2026-11-09 09:00:00', updated_at: '2026-11-09 09:00:00', message_count: 1,
})

const message = (id: number, content: string) => ({
  id, role: 'user', content, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-11-09 09:00:00',
})

/** Per-lane histories, so a cross-lane read would be visible on the screen. */
const HISTORY: Record<string, { messages: unknown[]; drafts: unknown[]; cards: unknown[] }> = {
  main: { messages: [message(1, 'main-only-text')], drafts: [], cards: [] },
  '7': { messages: [message(2, 'lane-seven-text')], drafts: [], cards: [] },
  '8': { messages: [message(3, 'lane-eight-text')], drafts: [], cards: [] },
}

let calls: { url: string; method: string; body: string | null }[] = []
let threads: ReturnType<typeof thread>[] = []
let nextThreadId = 9
let root: Root
let host: HTMLDivElement
let where = ''

function Where() {
  const l = useLocation()
  where = `${l.pathname}${l.search}`
  return null
}

function mount(path = '/chat/librarian') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="/chat" element={<AgentChatPage />} />
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const buttons = () => [...host.querySelectorAll('button')]
const byText = (t: string) => buttons().find(b => (b.textContent ?? '').trim() === t)
const urls = (method = 'GET') => calls.filter(c => c.method === method).map(c => c.url)

/** The confirm dialog renders outside the page host. */
const confirmButton = (label: string) =>
  [...document.body.querySelectorAll('button')].find(b => b.textContent === label && !host.contains(b))

beforeEach(() => {
  calls = []
  threads = [thread(7, 'Quarterly numbers'), thread(8, 'Supplier audit')]
  nextThreadId = 9
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') {
      return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
    }
    if (url.includes('/threads')) {
      if (method === 'POST') {
        const title = JSON.parse(String(init?.body ?? '{}')).title as string
        const t = thread(nextThreadId++, title)
        threads = [t, ...threads]
        return json({ thread: t }, 201)
      }
      if (method === 'PATCH') {
        const id = Number(url.split('/').pop())
        const patch = JSON.parse(String(init?.body ?? '{}')) as { title?: string; archived?: boolean }
        const found = threads.find(t => t.id === id)!
        const next = { ...found, ...(patch.title ? { title: patch.title } : {}), ...(patch.archived ? { archived: true } : {}) }
        threads = patch.archived ? threads.filter(t => t.id !== id) : threads.map(t => (t.id === id ? next : t))
        return json({ thread: next })
      }
      return json({ threads, max_open: 10 })
    }
    if (url.includes('/messages')) {
      if (method === 'DELETE') return json({ ok: true, removed: 1 })
      const lane = new URL(url, 'http://x').searchParams.get('thread_id') ?? 'main'
      return json(HISTORY[lane] ?? { messages: [], drafts: [], cards: [] })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
})

const list = () => host.querySelector('[data-testid="chat-message-list"]') as HTMLElement
const pane = () => host.querySelector<HTMLElement>('[data-testid="reply-thread-panel"][data-kind="side"]')
const link = (id: number) => host.querySelector<HTMLButtonElement>(`[data-testid="side-thread-link"][data-thread="${id}"]`)

/** Pick an item of the side-thread pane's own ⋯ menu. */
async function paneMenu(text: string) {
  pane()!.querySelector<HTMLButtonElement>('[data-testid="side-thread-more"]')!.click()
  const find = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => (i.textContent ?? '').trim() === text)
  await until(() => !!find())
  const item = find()
  expect(item, `menu item ${text}`).toBeTruthy()
  item!.click()
  await settle()
}

async function openSeven() {
  await mount()
  await until(() => !!link(7))
  link(7)!.click()
  await until(() => !!pane() && (pane()!.textContent ?? '').includes('lane-seven-text'))
  expect(pane()).not.toBeNull()
}

describe('side threads inline (obj 902441)', () => {
  it('opens on the main conversation with no tab rows; each side thread is an inline "N replies" link', async () => {
    await mount()
    await until(() => !!link(7) && !!link(8))
    expect(host.querySelector('[role="tablist"]')).toBeNull()
    expect(host.querySelector('[data-testid="lane-strip"]')).toBeNull()
    expect(list().textContent).toContain('main-only-text')
    expect(link(7)!.textContent).toContain('Quarterly numbers')
    expect(link(7)!.textContent).toContain('1 reply')
    expect(link(8)!.textContent).toContain('Supplier audit')
    // Only the main conversation was read for the page itself.
    expect(urls().filter(u => u.includes('/messages'))).toEqual(['/api/agent-chat/agents/librarian/messages?limit=50'])
  })

  it('a link opens THAT lane in the thread pane (?thread=7); the main conversation stays as it is', async () => {
    await openSeven()
    expect(where).toBe('/chat/librarian?thread=7')
    expect(urls()).toContain('/api/agent-chat/agents/librarian/messages?thread_id=7')
    expect(pane()!.textContent).toContain('lane-seven-text')
    expect(pane()!.textContent).toContain('Quarterly numbers')
    expect(pane()!.textContent).not.toContain('main-only-text')
    expect(list().textContent).toContain('main-only-text')
    expect(list().textContent).not.toContain('lane-seven-text')
    expect(link(7)!.getAttribute('aria-current')).toBe('true')
  })

  it('sends from the pane into its lane, by thread_id in the body', async () => {
    await openSeven()
    const box = host.querySelector('#reply-thread-input') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(box, 'into lane seven')
    box.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    ;(pane()!.querySelector('form') as HTMLFormElement).requestSubmit()
    await until(() => calls.some(c => c.method === 'POST' && c.url.split('?')[0].endsWith('/messages')))
    const post = calls.find(c => c.method === 'POST' && c.url.split('?')[0].endsWith('/messages'))!
    expect(JSON.parse(post.body!)).toMatchObject({ text: 'into lane seven', thread_id: 7 })
  })

  it('there is no "+ Side thread" button: Reply in thread starts a thread', async () => {
    await mount()
    await settle()
    expect(byText('+ Side thread')).toBeUndefined()
    expect(urls('POST').some(u => u.endsWith('/threads'))).toBe(false)
  })

  it('the ⋯ menu lists the side threads too, and picking one opens it', async () => {
    await mount()
    await until(() => !!link(7) && !!link(8))
    expect(await openHeaderMenu(host)).toEqual(expect.arrayContaining(['Quarterly numbers1', 'Supplier audit1']))
    await pickHeaderMenuItem(host, /^Supplier audit/)
    await until(() => where === '/chat/librarian?thread=8' && (pane()?.textContent ?? '').includes('lane-eight-text'))
    expect(where).toBe('/chat/librarian?thread=8')
    expect(pane()!.textContent).toContain('lane-eight-text')
  })

  it('Back / close returns to the conversation', async () => {
    await openSeven()
    ;(pane()!.querySelector('[data-testid="thread-pane-back"]') as HTMLButtonElement).click()
    await until(() => !pane() && where === '/chat/librarian')
    expect(pane()).toBeNull()
    expect(where).toBe('/chat/librarian')
  })

  it('never offers a control that claims to create a bot', async () => {
    await mount()
    await settle()
    for (const b of buttons()) {
      const label = `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`
      expect(label).not.toMatch(/new bot|add bot|create (a )?bot/i)
    }
  })
})

describe('clearing and closing never reach across to the main conversation', () => {
  it('Clear inside a side thread DELETEs that lane, never the bare messages URL', async () => {
    await openSeven()
    await paneMenu('Clear side thread')
    await until(() => !!confirmButton('Clear side thread'))
    confirmButton('Clear side thread')!.click()
    await until(() => urls('DELETE').length > 0)
    const dels = urls('DELETE')
    expect(dels).toEqual(['/api/agent-chat/agents/librarian/messages?thread_id=7'])
    expect(dels).not.toContain('/api/agent-chat/agents/librarian/messages')
  })

  it('the dialog promises the main conversation is kept', async () => {
    await openSeven()
    await paneMenu('Clear side thread')
    await until(() => !!confirmButton('Cancel'))
    expect(document.body.textContent).toContain('Your main conversation with Librarian is not changed.')
    confirmButton('Cancel')?.click()
  })

  it('Close archives the lane, closes the pane and drops its link', async () => {
    await openSeven()
    await paneMenu('Close side thread (messages are kept)')
    await until(() => !!confirmButton('Close side thread'))
    confirmButton('Close side thread')!.click()
    await until(() => calls.some(c => c.method === 'PATCH') && !pane() && !link(7))
    const patch = calls.find(c => c.method === 'PATCH')!
    expect(patch.url).toBe('/api/agent-chat/agents/librarian/threads/7')
    expect(JSON.parse(patch.body!)).toEqual({ archived: true })
    expect(urls('DELETE')).toEqual([])
    expect(pane()).toBeNull()
    expect(link(7)).toBeNull()
    expect(link(8)).not.toBeNull()
  })

  it('renames a lane in place, without touching any message', async () => {
    await openSeven()
    await paneMenu('Rename')
    await until(() => !!host.querySelector('#side-thread-name'))
    const input = host.querySelector('#side-thread-name') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, 'Q3 numbers')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    ;(input.closest('form') as HTMLFormElement).requestSubmit()
    await until(() => calls.some(c => c.method === 'PATCH') && (link(7)?.textContent ?? '').includes('Q3 numbers'))
    const patch = calls.find(c => c.method === 'PATCH')!
    expect(JSON.parse(patch.body!)).toEqual({ title: 'Q3 numbers' })
    expect(urls('DELETE')).toEqual([])
    expect(link(7)!.textContent).toContain('Q3 numbers')
  })
})

describe('side threads are additive', () => {
  it('a server that cannot list threads still shows the conversation', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: null })
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
      if (url.includes('/threads')) return new Response('nope', { status: 500 })
      if (url.includes('/messages')) return json(HISTORY.main)
      return json({})
    }))
    await mount()
    await settle()
    expect(host.textContent).toContain('main-only-text')
    expect(host.querySelector('[data-testid="side-thread-link"]')).toBeNull()
  })
})
