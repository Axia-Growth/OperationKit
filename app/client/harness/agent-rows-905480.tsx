/**
 * Fixture harness for obj 905480: the Agents list on /chat, drawn by the REAL
 * page component against sample data, to screenshot the rows at 1280px and 390px.
 *
 * Not part of the app bundle (`vite build` builds from index.html only).
 * `window.fetch` is stubbed below: no server, no live data. Every name and
 * number on screen is sample copy.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/agent-rows-905480.html
 *
 * The rows cover: Full access + unread + waiting decisions (the row that used
 * to clip), unread only, ready to close, a 99+ count, and a quiet row.
 */
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../src/index.css'
import type { ReactNode } from 'react'
import { AuthProvider, useAuth } from '../src/context/AuthContext'
import { AgentChatPage } from '../src/components/agent-chat/AgentChatPage'
import { invalidateBranding, DEFAULT_BRANDING } from '../src/hooks/useBranding'

void invalidateBranding(DEFAULT_BRANDING)

const WS = 'operationkit'
const bot = (slug: string, name: string, avatar: string, colour: string, fullAccess = false) => ({
  slug, name, file_name: name, description: `${name} sample`, avatar, colour, knowledge_folders: [], tools: [], model: null,
  provider: null, version: null, author: 'Sample', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
  ...(fullAccess ? { full_access: { workspaces: [{ workspace: WS, expires_at: null }] } } : {}),
})
const BOTS = [
  bot('operation-kit-dev', 'Operation Kit Dev', 'OK', 'green', true),
  bot('business-development', 'Business Development', 'BD', 'blue', true),
  bot('example-cto', 'Example CTO', 'AC', 'pink'),
  bot('marketing', 'Operation Kit Marketing', 'OM', 'amber', true),
  bot('sales-bot', 'Sales Bot', 'SB', 'grey'),
]
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19)
const row = (position: number, unread: number, preview: string, minAgo: number) => ({
  pinned: false, hidden: false, section_id: null, pin_position: position, marked_unread: false, unread_count: unread, unread: unread > 0,
  last_message: { preview, role: 'assistant', created_at: at(minAgo), thread_title: null },
})
const SIDEBAR = {
  sections: [], max_pins: 12, max_sections: 20,
  bots: {
    'operation-kit-dev': row(0, 3, 'The pull request is open and the checks are running, I will report when they finish', 4),
    'business-development': row(1, 12, 'Drafted the follow-up for the three open deals from this week', 18),
    'example-cto': row(2, 2, 'Two goals are finished and ready for you to close', 40),
    'marketing': row(3, 140, 'Posted the weekly summary of every channel with the numbers', 75),
    'sales-bot': row(4, 0, 'Nothing new since yesterday', 600),
  },
}
const DECISIONS = { 'operation-kit-dev': 3, 'business-development': 1 }
const BY_OWNER = {
  'operation-kit-dev': { active: 4, needs_you: 3, review: 1, closable_review: 1, closed: 2 },
  'business-development': { active: 2, needs_you: 1, review: 0, closable_review: 0, closed: 0 },
  'example-cto': { active: 3, needs_you: 0, review: 2, closable_review: 2, closed: 1 },
  'marketing': { active: 2, needs_you: 0, review: 0, closable_review: 0, closed: 4 },
  'sales-bot': { active: 0, needs_you: 0, review: 0, closable_review: 0, closed: 3 },
}
const idle = (slug: string) => ({ slug, state: 'idle', line: 'Idle', focus_id: null, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0, review_only: 0 } })

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
window.fetch = async (input: RequestInfo | URL) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const p = url.split('?')[0]
  if (p === '/api/auth/me') return json({ id: 1, username: 'sample', role: 'admin', workspaces: [{ workspace: WS, role: 'admin' }] })
  if (p === '/api/branding') return json(DEFAULT_BRANDING)
  if (p === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null, tool_catalog: [] })
  if (p === '/api/agent-chat/sidebar') return json(SIDEBAR)
  if (p === '/api/decisions/queue/count') return json({ count: 4, ids: [1, 2, 3, 4], by_bot: DECISIONS, other: 0, bot_of: { '1': 'operation-kit-dev', '2': 'operation-kit-dev', '3': 'operation-kit-dev', '4': 'business-development' } })
  if (p === '/api/agent-chat/bot-status') return json({ bots: Object.fromEntries(BOTS.map(b => [b.slug, idle(b.slug)])), needs_you_total: 4, review_only_total: 0 })
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/summary') {
    return json({ workspace: WS, counts: { needs_you: 4, stuck: 0, working: 5, review: 3, closed: 10, dropped: 0 }, closable_review: 3, needs_person: 4, active: 11, truncated: false, by_owner: BY_OWNER })
  }
  if (p === '/api/loops') return json({ loops: [], next_before: null })
  if (p.endsWith('/threads')) return json({ threads: [], max_open: 10 })
  if (p.endsWith('/messages')) return json({ messages: [], drafts: [], cards: [] })
  if (p.endsWith('/work')) return json({ slug: '', owner_token: '', workspaces: [WS], groups: { running: [], review: [], queued: [], done: [] }, counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0 }, state: 'idle', line: 'Idle' })
  return json({})
}
class QuietSocket { readyState = 0; close() {} send() {} addEventListener() {} removeEventListener() {} }
Object.assign(window, { WebSocket: QuietSocket })

function SignedIn({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  return loading || !user ? null : <>{children}</>
}

createRoot(document.getElementById('root')!).render(
  <AuthProvider><SignedIn>
    <div className="h-screen">
      <MemoryRouter initialEntries={['/chat']}>
        <Routes>
          <Route path="/chat" element={<AgentChatPage workspace={WS} />} />
          <Route path="/chat/:slug" element={<AgentChatPage workspace={WS} />} />
        </Routes>
      </MemoryRouter>
    </div>
  </SignedIn></AuthProvider>,
)
