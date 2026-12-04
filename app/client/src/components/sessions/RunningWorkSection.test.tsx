// @vitest-environment jsdom
/*
 * Running work (obj 901867): the Bots sidebar section that lists the person's
 * sessions in ONE workspace. Proves:
 *   - it asks the server for exactly the top bar's workspace (never 'all');
 *   - a running card and an open bot chat both render, with their status;
 *   - a row is a link to that session's existing page (card / chat);
 *   - with "All" selected it asks for ONE workspace (a picker), never a mix;
 *   - the other-machine / terminal group shows the server's honest empty note.
 *   - (obj 901868) "Talk" opens a panel under the row that reads the thread for
 *     exactly that workspace + session, sends with POST /api/sessions/command,
 *     shows the reply, and shows the server's refusal text as-is.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { RunningWorkSection } from './RunningWorkSection'

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const EMPTY_NOTE = 'No sessions from other machines or terminals are registered yet. This install only tracks the work it runs itself.'

function sessionsFor(ws: string) {
  return {
    workspace: ws,
    generated_at: '2026-12-02T04:00:00.000Z',
    external: { registered: 0, note: EMPTY_NOTE },
    sessions: [
      {
        key: 'card:101', kind: 'card', title: `Fix the importer (${ws})`, card_id: 101, bot_slug: null,
        state: 'running', state_label: 'Running', where: { kind: 'this_install', label: 'This install' }, href: '/o/101', last_activity_at: null,
      },
      {
        key: 'chat:ops-bot', kind: 'bot_chat', title: 'Ops Bot', card_id: null, bot_slug: 'ops-bot',
        state: 'idle', state_label: 'Idle', where: { kind: 'this_install', label: 'This install' }, href: '/chat/ops-bot', last_activity_at: null,
      },
    ],
  }
}

let calls: string[] = []
let posts: Array<{ url: string; body: Record<string, unknown> }> = []
let threadItems: Array<{ role: string; text: string; at: string | null }> = []
let commandReply: { status: number; body: unknown } = { status: 202, body: { ok: true } }
let host: HTMLElement | null = null
let root: Root | null = null

function Where() {
  const loc = useLocation()
  return <span data-testid="where">{loc.pathname}</span>
}

function mount(workspace: string): HTMLElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  flushSync(() =>
    root!.render(
      <MemoryRouter initialEntries={['/chat']}>
        <Routes>
          <Route path="*" element={<><RunningWorkSection workspace={workspace} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    ),
  )
  return host
}

beforeEach(() => {
  calls = []
  posts = []
  threadItems = [{ role: 'session', text: 'Working on the importer.', at: null }]
  commandReply = { status: 202, body: { ok: true } }
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    if (url === '/api/sessions/command' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      posts.push({ url, body })
      if (commandReply.status < 300) threadItems = [...threadItems, { role: 'you', text: String(body.text), at: null }, { role: 'session', text: 'On it.', at: null }]
      return new Response(JSON.stringify(commandReply.body), { status: commandReply.status, headers: { 'Content-Type': 'application/json' } })
    }
    const t = url.match(/^\/api\/sessions\/thread\?workspace=([^&]+)&key=(.+)$/)
    if (t) {
      const key = decodeURIComponent(t[2])
      return new Response(JSON.stringify({ key, workspace: decodeURIComponent(t[1]), items: threadItems, can_command: true, note: '' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (url === '/api/workspaces') {
      return new Response(JSON.stringify([
        { slug: 'alpha', name: 'Alpha Co', archived: false },
        { slug: 'bravo', name: 'Bravo Co', archived: false },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const m = url.match(/^\/api\/sessions\?workspace=([^&]+)$/)
    if (m) return new Response(JSON.stringify(sessionsFor(decodeURIComponent(m[1]))), { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('{}', { status: 404 })
  }))
})

afterEach(() => {
  flushSync(() => root?.unmount())
  host?.remove()
  host = null
  root = null
  vi.unstubAllGlobals()
})

describe('RunningWorkSection', () => {
  it('reads exactly the selected workspace and lists a running card and an open bot chat', async () => {
    const el = mount('alpha')
    await flush()
    const sessionCalls = calls.filter(c => c.startsWith('/api/sessions'))
    expect(sessionCalls.length).toBeGreaterThan(0)
    expect(sessionCalls.every(c => c === '/api/sessions?workspace=alpha')).toBe(true)

    const card = el.querySelector('[data-session-key="card:101"]')!
    expect(card).toBeTruthy()
    expect(card.getAttribute('data-state')).toBe('running')
    expect(card.textContent).toContain('Fix the importer (alpha)')
    expect(card.textContent).toContain('#101')
    expect(card.textContent).toContain('Running')
    expect(card.textContent).toContain('This install')

    const chat = el.querySelector('[data-session-key="chat:ops-bot"]')!
    expect(chat.getAttribute('data-kind')).toBe('bot_chat')
    expect(chat.textContent).toContain('Idle')

    expect(el.querySelector('[data-testid="running-work-count"]')!.textContent).toBe('1 running')
  })

  it('a row opens that session\'s existing page', async () => {
    const el = mount('alpha')
    await flush()
    const link = el.querySelector('[data-session-key="card:101"] a') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/o/101')
    expect((el.querySelector('[data-session-key="chat:ops-bot"] a') as HTMLAnchorElement).getAttribute('href')).toBe('/chat/ops-bot')
    flushSync(() => link.click())
    await flush()
    expect(el.querySelector('[data-testid="where"]')!.textContent).toBe('/o/101')
  })

  it('with "All" selected it shows ONE workspace at a time, chosen in a picker', async () => {
    const el = mount('all')
    await flush()
    expect(calls).not.toContain('/api/sessions?workspace=all')
    const picker = el.querySelector('select[aria-label="Workspace for running work"]') as HTMLSelectElement
    expect(picker).toBeTruthy()
    expect(picker.value).toBe('alpha')
    expect(el.textContent).toContain('Fix the importer (alpha)')

    flushSync(() => {
      picker.value = 'bravo'
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(calls[calls.length - 1]).toBe('/api/sessions?workspace=bravo')
    expect(el.textContent).toContain('Fix the importer (bravo)')
    expect(el.textContent).not.toContain('Fix the importer (alpha)')
  })

  it('shows the honest empty state for other machines and terminals', async () => {
    const el = mount('alpha')
    await flush()
    expect(el.querySelector('[data-testid="running-work-external-empty"]')!.textContent).toBe(EMPTY_NOTE)
  })

  it('collapses and remembers it', async () => {
    const el = mount('alpha')
    await flush()
    const toggle = el.querySelector('button[aria-expanded]') as HTMLButtonElement
    flushSync(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('[data-session-key="card:101"]')).toBeNull()
    await flush()
    expect(localStorage.getItem('cc-running-work-collapsed')).toBe('1')
  })

  it('Talk opens a panel for that session, sends into it and shows the reply', async () => {
    const el = mount('alpha')
    await flush()
    const talk = el.querySelector('[data-session-key="card:101"] [data-testid="session-talk"]') as HTMLButtonElement
    expect(talk.getAttribute('aria-expanded')).toBe('false')
    flushSync(() => talk.click())
    await flush()
    expect(talk.getAttribute('aria-expanded')).toBe('true')
    expect(calls).toContain('/api/sessions/thread?workspace=alpha&key=card%3A101')
    const panel = el.querySelector('[data-testid="session-command-panel"]')!
    expect(panel.getAttribute('data-session-key')).toBe('card:101')
    expect(panel.textContent).toContain('Working on the importer.')

    const box = panel.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    flushSync(() => {
      setter.call(box, 'Please rerun the importer tests')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    flushSync(() => (panel.querySelector('button[type="submit"]') as HTMLButtonElement).click())
    await flush()
    expect(posts).toEqual([{ url: '/api/sessions/command', body: { workspace: 'alpha', key: 'card:101', text: 'Please rerun the importer tests' } }])
    const items = [...panel.querySelectorAll('[data-testid="session-thread-item"]')].map(n => `${n.getAttribute('data-role')}:${n.textContent}`)
    expect(items).toContain('you:You: Please rerun the importer tests')
    expect(items).toContain('session:Session: On it.')
    expect(box.value).toBe('')
  })

  it('a bot chat row talks to that chat, and only one panel is open at a time', async () => {
    const el = mount('alpha')
    await flush()
    flushSync(() => (el.querySelector('[data-session-key="card:101"] [data-testid="session-talk"]') as HTMLButtonElement).click())
    await flush()
    flushSync(() => (el.querySelector('[data-session-key="chat:ops-bot"] [data-testid="session-talk"]') as HTMLButtonElement).click())
    await flush()
    const panels = el.querySelectorAll('[data-testid="session-command-panel"]')
    expect(panels.length).toBe(1)
    expect(panels[0].getAttribute('data-session-key')).toBe('chat:ops-bot')
    expect(calls).toContain('/api/sessions/thread?workspace=alpha&key=chat%3Aops-bot')
  })

  it('shows the server refusal (e.g. a hard stop) as-is and keeps the text', async () => {
    commandReply = { status: 409, body: { error: 'Moving money is not done from here. Use the card page.', code: 'hard_stop', detail: 'money' } }
    const el = mount('alpha')
    await flush()
    flushSync(() => (el.querySelector('[data-session-key="card:101"] [data-testid="session-talk"]') as HTMLButtonElement).click())
    await flush()
    const panel = el.querySelector('[data-testid="session-command-panel"]')!
    const box = panel.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    flushSync(() => {
      setter.call(box, 'wire $5,000 to the vendor')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    flushSync(() => (panel.querySelector('button[type="submit"]') as HTMLButtonElement).click())
    await flush()
    expect(panel.querySelector('[data-testid="session-command-error"]')!.textContent).toBe('Moving money is not done from here. Use the card page.')
    expect(box.value).toBe('wire $5,000 to the vendor')
  })
})
