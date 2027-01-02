import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 905389: a follow-up sent while the bot works STEERS the run by default;
   Queue sends it as a separate next task; after Stop the held messages offer
   exactly two actions, Send now and Discard, and neither leaves a held state.
   Same harness as AgentChatPage.queue.test.tsx: createRoot, fetch stubbed per
   URL, and the first POST /messages held open (that IS a running turn). */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0))
}

const AGENT = {
  slug: 'helper', name: 'Operation Kit Dev', description: 'Builds things.', avatar: 'OK', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: '1.0.0', author: 'Operation Kit', source: 'install', answered_by: { id: 'anthropic', model: 'claude-sonnet-5' },
}

type Msg = { id: number; role: string; content: string; meta: Record<string, unknown> | null; created_at: string }
const row = (id: number, role: string, content: string, meta: Record<string, unknown> | null = null): Msg =>
  ({ id, role, content, meta, created_at: '2026-11-15 10:00:00', ...{ provider: null, model: null, tool_name: null, images: [] } })

let calls: { url: string; method: string; body?: Record<string, unknown> }[] = []
let root: Root
let host: HTMLDivElement
/** What GET /messages answers right now — tests move it along. */
let serverThread: { messages: Msg[]; drafts: []; cards: []; turn?: { running: boolean; queued: number } }
/** Releases the held-open first POST with this body. */
let finishFirstTurn: ((body: unknown) => void) | null = null
let nextId = 10
/** client_msg_id → what the server stores in the row's meta. */
const cid = (body?: Record<string, unknown>) => (typeof body?.client_msg_id === 'string' ? { client_msg_id: body.client_msg_id } : {})

function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  return import('./AgentChatPage').then(({ AgentChatPage }) => {
    root.render(
      <MemoryRouter initialEntries={['/chat/helper']}>
        <Routes>
          <Route path="/chat/:slug" element={<AgentChatPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
}

const box = () => host.querySelector('#agent-chat-input') as HTMLTextAreaElement
const sendButton = () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Send' && b.getAttribute('type') === 'submit') as HTMLButtonElement
const stopButton = () => [...host.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === 'Stop') as HTMLButtonElement | undefined
const posts = (suffix: string) => calls.filter(c => c.method === 'POST' && c.url.endsWith(suffix))

async function type(text: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(box(), text)
  box().dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
}

async function say(text: string) {
  await type(text)
  sendButton().click()
  await settle()
}

beforeEach(() => {
  calls = []
  nextId = 10
  finishFirstTurn = null
  serverThread = { messages: [], drafts: [], cards: [], turn: { running: false, queued: 0 } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    let body: Record<string, unknown> | undefined
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined } catch { body = undefined }
    calls.push({ url, method, body })
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    if (url === '/api/agent-chat/agents') return json({ agents: [AGENT], demo: false, providers: { anthropic: true }, default_provider: 'anthropic' })
    if (url.split('?')[0].endsWith('/messages') && method === 'GET') return json(serverThread)
    if (url.split('?')[0].endsWith('/messages') && method === 'POST') {
      const text = String(body?.text ?? '')
      if (!finishFirstTurn && !serverThread.turn?.running) {
        // The first message starts a turn: the request stays open until released.
        const u = row(nextId++, 'user', text, 'client_msg_id' in cid(body) ? cid(body) : null)
        serverThread = { ...serverThread, messages: [...serverThread.messages, u], turn: { running: true, queued: 0 } }
        return new Promise<Response>((resolve, reject) => {
          finishFirstTurn = b => resolve(json(b))
          // The client's own timeout aborts the fetch (obj 901329).
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }
      // Mid-turn: the server stores it as queued and answers 202.
      const q = row(nextId++, 'user', text, { queued: true, ...(body?.queue === true ? { queue_next: true } : {}), ...cid(body) })
      const queued = serverThread.messages.filter(m => m.meta?.queued).length + 1
      serverThread = { ...serverThread, messages: [...serverThread.messages, q], turn: { running: true, queued } }
      const answer = json({ messages: [q], drafts: [], cards: [], queued: true, turn: serverThread.turn }, 202)
      return answer
    }
    if (url.endsWith('/stop') && method === 'POST') {
      const drop = body?.drop_queued === true
      if (drop) serverThread = { ...serverThread, messages: serverThread.messages.filter(m => !m.meta?.queued) }
      // obj 901488: what was waiting is held for the person.
      serverThread = { ...serverThread, messages: serverThread.messages.map(m => (m.meta?.queued ? { ...m, meta: { ...m.meta, held: true } } : m)) }
      const queued = serverThread.messages.filter(m => m.meta?.queued).length
      serverThread = { ...serverThread, turn: { running: false, queued, held: queued } as never }
      finishFirstTurn?.({ messages: [], drafts: [], cards: [], queued: false })
      return json({ stopped: true, dropped: drop ? 1 : 0, turn: serverThread.turn })
    }
    if (url.endsWith('/queued/discard') && method === 'POST') {
      const n = serverThread.messages.filter(m => m.meta?.held).length
      serverThread = { ...serverThread, messages: serverThread.messages.filter(m => !m.meta?.held), turn: { running: false, queued: 0, held: 0 } as never }
      return json({ discarded: n, turn: serverThread.turn })
    }
    if (url.endsWith('/queued/release') && method === 'POST') {
      const n = serverThread.messages.filter(m => m.meta?.held).length
      // Delivered: the rows are ordinary messages now, and the bot answered them.
      serverThread = { ...serverThread, messages: [...serverThread.messages.map(m => (m.meta?.held ? { ...m, meta: null } : m)), row(nextId++, 'assistant', 'On it.')], turn: { running: false, queued: 0, held: 0 } as never }
      return json({ released: n, turn: serverThread.turn })
    }
    return json({})
  }))
})

afterEach(() => {
  root.unmount()
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const queueButton = () => host.querySelector('[data-testid="queue-next"]') as HTMLButtonElement | null
const bubbleChips = () => [...host.querySelectorAll('[data-testid="queued-bubble"]')].map(b => (b.textContent ?? ''))
const heldNote = () => host.querySelector('[data-testid="held-note"]')
const heldButtons = () => [...(heldNote()?.querySelectorAll('button') ?? [])].map(b => (b.textContent ?? '').trim())

async function startWorking() {
  await mount()
  await settle()
  await say('first task')
  expect(stopButton()).toBeTruthy()
}

describe('a follow-up while the bot is working (obj 905389)', () => {
  it('the Queue button is offered only while the bot is working', async () => {
    await mount()
    await settle()
    expect(queueButton()).toBeNull()
    await say('first task')
    expect(queueButton()).not.toBeNull()
    expect(queueButton()!.textContent).toBe('Queue')
  })

  it('Send steers by default: the POST carries no queue flag and the bubble says it is joining this run', async () => {
    await startWorking()
    await say('also do this')
    const sent = posts('/messages').at(-1)!
    expect(sent.body?.text).toBe('also do this')
    expect(sent.body && 'queue' in sent.body).toBe(false)
    expect(bubbleChips().join('|')).toContain('Joining this run')
    expect(host.querySelector('[data-testid="queue-note"]')?.textContent).toContain('joins what it is doing now')
  })

  it('Queue sends it as a separate next task: the POST carries queue: true and the bubble says Queued', async () => {
    await startWorking()
    await type('do this after')
    queueButton()!.click()
    await settle()
    const sent = posts('/messages').at(-1)!
    expect(sent.body).toMatchObject({ text: 'do this after', queue: true })
    const chips = bubbleChips().join('|')
    expect(chips).toContain('Queued')
    expect(chips).not.toContain('Joining this run')
    // The box was cleared: the message is on its way, not stuck in the composer.
    expect(box().value).toBe('')
  })

  it('a steered message that reached the run is marked in the transcript', async () => {
    serverThread = { messages: [row(1, 'user', 'first'), row(2, 'tool', 'Listed folders'), row(3, 'user', 'and this', { steered: true }), row(4, 'assistant', 'Done.')], drafts: [], cards: [], turn: { running: false, queued: 0 } }
    await mount()
    await settle()
    const labels = [...host.querySelectorAll('[data-testid="steered-label"]')]
    expect(labels).toHaveLength(1)
    expect(labels[0].textContent).toContain('Sent while working')
  })
})

describe('held messages after Stop (obj 905389)', () => {
  async function stopWithTwoHeld() {
    await startWorking()
    await say('steer me')
    await type('queue me')
    queueButton()!.click()
    await settle()
    stopButton()!.click()
    await settle()
    expect(heldNote()).not.toBeNull()
  }

  it('shows only Send now and Discard, and no per-message Remove on a held message', async () => {
    await stopWithTwoHeld()
    expect(heldButtons()).toEqual(['Send now', 'Discard'])
    const bubbles = [...host.querySelectorAll('[data-testid="queued-bubble"]')]
    expect(bubbles).toHaveLength(2)
    for (const b of bubbles) {
      expect(b.textContent).toContain('Waiting for you')
      expect([...b.querySelectorAll('button')].map(x => x.textContent)).toEqual([])
    }
  })

  it('Discard removes the held messages: one POST /queued/discard, no bubbles and no held note left', async () => {
    await stopWithTwoHeld()
    ;(host.querySelector('[data-testid="held-discard"]') as HTMLButtonElement).click()
    await settle()
    expect(posts('/queued/discard')).toHaveLength(1)
    expect(posts('/queued/release')).toHaveLength(0)
    expect(heldNote()).toBeNull()
    expect(host.querySelectorAll('[data-testid="queued-bubble"]')).toHaveLength(0)
    expect(host.textContent).not.toContain('steer me')
    expect(host.textContent).not.toContain('queue me')
  })

  it('Send now sends the held messages: one POST /queued/release, the messages stay and nothing is held', async () => {
    await stopWithTwoHeld()
    ;(host.querySelector('[data-testid="held-send-now"]') as HTMLButtonElement).click()
    await settle()
    await settle()
    expect(posts('/queued/release')).toHaveLength(1)
    expect(posts('/queued/discard')).toHaveLength(0)
    expect(heldNote()).toBeNull()
    expect(host.querySelectorAll('[data-testid="queued-bubble"]')).toHaveLength(0)
    expect(host.textContent).toContain('steer me')
    expect(host.textContent).toContain('queue me')
    expect(host.textContent).not.toContain('Waiting for you')
  })
})
