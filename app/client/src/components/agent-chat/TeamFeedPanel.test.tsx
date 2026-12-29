import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { TeamFeedPanel } from './TeamFeedPanel'

/* obj 903028 — multiplayer phase 4: the Team feed shows who asked (a chip per
   message, "via MCP" for an outside agent), "N replies" with the viewer's unread
   count, and opening a thread marks it read. */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let requests: { url: string; method: string }[] = []
let unread = 2

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  requests = []
  unread = 2
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? 'GET' })
    if (url.endsWith('/read')) { unread = 0; return json({ ok: true }) }
    if (url.includes('/team/threads/9')) return json({ thread: { id: 9 }, messages: [{ id: 11, role: 'assistant', content: 'Here is the answer', thread_id: 9, sender: { kind: 'agent', user_id: null, label: 'Crew', via: null }, created_at: '' }] })
    return json({ messages: [
      { id: 1, role: 'user', content: 'What is due today?', thread_id: null, sender: { kind: 'person', user_id: 4, label: 'jess', via: 'web' }, created_at: '', reply_thread: { id: 9, replies: 2, unread } },
      { id: 2, role: 'user', content: 'Draft the update', thread_id: null, sender: { kind: 'outside_agent', user_id: 5, label: 'Grok Bot, acting for sam', via: 'mcp' }, created_at: '', reply_thread: null },
    ] })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve() }) }

describe('TeamFeedPanel', () => {
  it('shows sender chips and unread replies, and opening a thread reads it', async () => {
    await act(async () => { root.render(<TeamFeedPanel slug="crew" />) })
    await flush()
    const chips = Array.from(host.querySelectorAll('[data-testid="sender-chip"]')).map(c => c.textContent)
    expect(chips).toEqual(['jess', 'Grok Bot, acting for samvia MCP'])
    expect(host.querySelector('[data-testid="team-feed-unread"]')?.textContent).toBe('2 new')
    const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.startsWith('2 replies'))!
    await act(async () => { btn.click() })
    await flush()
    expect(host.querySelector('[data-testid="team-feed-thread"]')?.textContent).toContain('Here is the answer')
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/team/threads/9/read'))).toBe(true)
    expect(host.querySelector('[data-testid="team-feed-unread"]')).toBeNull()
  })
})
