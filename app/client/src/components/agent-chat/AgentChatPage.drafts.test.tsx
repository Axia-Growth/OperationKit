import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { botChatDraftKey } from '../../lib/composerDrafts'

/* obj 905393 — the bot chat composer keeps its unsent draft.

   Locked here, on the real Bots page (list, conversation, composer):
   1. A draft typed for a bot is still in that bot's box after a page reload.
   2. It is still there after the session expired and the SAME person signed in
      again, and a DIFFERENT person signing in on the same browser never sees it.
   3. Each bot keeps its own draft: bot B never shows bot A's text.
   4. Sending the message forgets the draft at once; so does emptying the box.
   5. A pasted key is never written to storage.

   A "reload" here is what a reload is to the page: the whole React tree is torn
   down and mounted again, and only localStorage carries over. A sign-out is the
   same with another person behind `useAuth`. */

let signedIn: { id: number; username: string; role: string } = { id: 2, username: 'jordan', role: 'admin' }
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: signedIn, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function until(ok: () => boolean, max = 300) {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 5))
  expect(ok(), 'page settled').toBe(true)
}

const bot = (slug: string, name: string) => ({
  slug, name, description: `${name} does things.`, avatar: name.slice(0, 2).toUpperCase(), colour: 'green',
  knowledge_folders: [], tools: ['search'], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const BOTS = [bot('alpha', 'Alpha'), bot('beta', 'Beta')]
const thread = (slug: string) => ({
  messages: [
    { id: 1, role: 'user', content: `Question for ${slug}`, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-11-14 09:00:00' },
    { id: 2, role: 'assistant', content: `Hello from ${slug}`, provider: 'demo', model: 'scripted', tool_name: null, meta: null, created_at: '2026-11-14 09:00:01' },
  ],
  drafts: [],
  cards: [],
})

let posts: { url: string; body: string }[] = []
let root: Root | null = null
let host: HTMLDivElement | null = null

async function mount(path: string, name: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const { AgentChatPage } = await import('./AgentChatPage')
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat" element={<AgentChatPage />} />
        <Route path="/chat/:slug" element={<AgentChatPage />} />
      </Routes>
    </MemoryRouter>,
  )
  await until(() => !!conversation(name)?.textContent?.includes('Hello from'))
}

/** Tear the page down the way a reload or a sign-out does: nothing in memory survives. */
function unmount() {
  root?.unmount()
  host?.remove()
  root = null
  host = null
}

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
const conversation = (name: string) => host!.querySelector(`section[aria-label="Conversation with ${name}"]`)
const rowButton = (slug: string) => host!.querySelector(`nav[aria-label="Agents"] li[data-bot="${slug}"] button`) as HTMLButtonElement
const box = () => host!.querySelector('textarea#agent-chat-input') as HTMLTextAreaElement
const stored = (userId: number, slug: string) => localStorage.getItem(botChatDraftKey(userId, slug)!)

async function type(value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value)
  box().dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => box().value === value)
}
async function switchTo(slug: string, name: string) {
  rowButton(slug).click()
  await until(() => !!conversation(name)?.textContent?.includes(`Hello from ${slug}`))
}

beforeEach(() => {
  localStorage.clear()
  signedIn = { id: 2, username: 'jordan', role: 'admin' }
  posts = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null })
    const m = url.match(/^\/api\/agent-chat\/agents\/([^/]+)\/messages(?:\?limit=50)?$/)
    if (m && method === 'GET') return json(thread(decodeURIComponent(m[1])))
    if (m && method === 'POST') {
      posts.push({ url, body: String(init?.body ?? '') })
      return json({ messages: [], drafts: [], cards: [] })
    }
    if (url.endsWith('/threads')) return json({ threads: [], max_open: 5 })
    return json({})
  }))
})

afterEach(() => {
  unmount()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('bot chat composer drafts (obj 905393)', () => {
  it('restores the unsent draft for a bot after a page reload', async () => {
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('')
    await type('half a thought for alpha')

    unmount() // reload
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('half a thought for alpha')
  })

  it('restores the draft when the same person signs in again after the session expired', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('written before the session ran out')

    unmount() // session expired: the app is replaced by the sign-in page
    signedIn = { id: 2, username: 'jordan', role: 'admin' } // the same person signs in again
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('written before the session ran out')
  })

  it('never shows one person\'s draft to a different person on the same browser', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('private note from jordan')
    unmount()

    signedIn = { id: 3, username: 'sam', role: 'member' }
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('')
    // Sam's own draft is kept beside Jordan's, under Sam's id.
    await type('sam writes here')
    unmount()
    expect(JSON.parse(stored(3, 'alpha')!).text).toBe('sam writes here')
    expect(JSON.parse(stored(2, 'alpha')!).text).toBe('private note from jordan')

    signedIn = { id: 2, username: 'jordan', role: 'admin' }
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('private note from jordan')
  })

  it('keeps a separate draft per bot: bot B never shows bot A\'s text', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('draft for alpha')

    await switchTo('beta', 'Beta')
    expect(box().value).toBe('')
    await type('draft for beta')

    await switchTo('alpha', 'Alpha')
    expect(box().value).toBe('draft for alpha')
    await switchTo('beta', 'Beta')
    expect(box().value).toBe('draft for beta')

    unmount() // and both survive a reload, each under its own bot
    await mount('/chat/beta', 'Beta')
    expect(box().value).toBe('draft for beta')
    await switchTo('alpha', 'Alpha')
    expect(box().value).toBe('draft for alpha')
  })

  it('clears the saved draft once the message is sent', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('send me')
    await until(() => stored(2, 'alpha') !== null)

    ;(host!.querySelector('form button[type="submit"]') as HTMLButtonElement).click()
    await until(() => posts.length === 1)
    expect(posts[0].body).toContain('send me')
    expect(box().value).toBe('')
    expect(stored(2, 'alpha')).toBeNull()

    unmount()
    expect(stored(2, 'alpha')).toBeNull()
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('')
  })

  it('clears the saved draft when the composer is emptied', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('never mind')
    await until(() => stored(2, 'alpha') !== null)
    await type('')
    await until(() => stored(2, 'alpha') === null)

    unmount()
    await mount('/chat/alpha', 'Alpha')
    expect(box().value).toBe('')
  })

  it('does not write a pasted key to storage', async () => {
    await mount('/chat/alpha', 'Alpha')
    await type('plain words')
    await until(() => stored(2, 'alpha') !== null)
    const key = `sk-ant-${'a1B2'.repeat(8)}`
    await type(`here is my key ${key}`)
    await until(() => stored(2, 'alpha') === null)

    unmount()
    expect(stored(2, 'alpha')).toBeNull()
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!) ?? '').not.toContain(key)
    }
  })
})
