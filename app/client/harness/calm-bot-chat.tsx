/**
 * Fixture harness for Calm redesign 7/9 (obj 902315): the bot list + chat and
 * Settings › Branding, drawn by the REAL page components against sample data.
 *
 * Not part of the app bundle — `vite build` builds from index.html only.
 * `window.fetch` is stubbed below, so no server is involved and no live data is
 * read or written. Every name and number on screen is sample copy.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/calm-bot-chat.html?theme=dark&view=chat
 *
 * view = chat | drag | attached | runs | branding
 */
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../src/index.css'
import type { ReactNode } from 'react'
import { AuthProvider, useAuth } from '../src/context/AuthContext'
import { AgentChatPage } from '../src/components/agent-chat/AgentChatPage'
import { BrandingPanel } from '../src/components/settings/BrandingPanel'
import { invalidateBranding, DEFAULT_BRANDING, type Branding } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'

const params = new URLSearchParams(location.search)
const view = params.get('view') ?? 'chat'

// ?brand=clay swaps in the Clay alternate accent (Figma 40:532) to show the one-token white-label.
const tokens = params.get('brand') === 'clay'
  ? { ...DEFAULT_BRANDING.tokens, accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentFg: '#FFFFFF' }
  : DEFAULT_BRANDING.tokens
const KIT: Branding = { ...DEFAULT_BRANDING, tokens, icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark }
void invalidateBranding(KIT)

const bot = (slug: string, name: string, avatar: string, colour: string, description: string) => ({
  slug, name, file_name: name, description, avatar, colour, knowledge_folders: [], tools: ['create_objective'], model: null,
  provider: null, version: null, author: 'Sample', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const BOTS = [
  bot('general', 'General', 'CS', 'pink', 'Draft ready for approval'),
  bot('example-cto', 'Example CTO', 'AC', 'blue', 'Opened PR #998'),
  bot('operation-kit', 'Operation Kit', 'OK', 'green', 'Waiting on checks'),
  bot('example-outbound', 'Example Outbound', 'AO', 'amber', 'Planning the December send'),
  bot('example-seo', 'Example SEO', 'AS', 'grey', 'Finished the copy audit'),
]
const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19)
const last = (preview: string, minAgo: number) => ({ preview, role: 'assistant', created_at: at(minAgo), thread_title: null })
const SIDEBAR = {
  sections: [], max_pins: 12, max_sections: 20,
  bots: {
    'general': { pinned: false, hidden: false, section_id: null, pin_position: 0, marked_unread: false, unread_count: 1, unread: true, last_message: last('Draft ready for approval', 30) },
    'example-cto': { pinned: false, hidden: false, section_id: null, pin_position: 1, marked_unread: false, unread_count: 0, unread: false, last_message: last('Opened PR #998', 12) },
    'operation-kit': { pinned: false, hidden: false, section_id: null, pin_position: 2, marked_unread: false, unread_count: 0, unread: false, last_message: last('Waiting on checks', 50) },
    'example-outbound': { pinned: false, hidden: false, section_id: null, pin_position: 3, marked_unread: false, unread_count: 0, unread: false, last_message: last('Planning the December send', 120) },
    'example-seo': { pinned: false, hidden: false, section_id: null, pin_position: 4, marked_unread: false, unread_count: 0, unread: false, last_message: last('Finished the copy audit', 600) },
  },
}
const BY_OWNER = {
  'general': { active: 2, needs_you: 1, review: 0, closed: 1 },
  'example-cto': { active: 3, needs_you: 1, review: 1, closed: 2 },
  'operation-kit': { active: 3, needs_you: 0, review: 1, closed: 5 },
  'example-seo': { active: 0, needs_you: 0, review: 0, closed: 3 },
}
const summaryFor = (owner: string | null) => {
  if (!owner) return { workspace: null, counts: { needs_you: 2, stuck: 0, working: 5, review: 2, closed: 11, dropped: 0 }, needs_person: 4, active: 8, truncated: false, by_owner: BY_OWNER }
  const o = BY_OWNER[owner as keyof typeof BY_OWNER] ?? { active: 0, needs_you: 0, review: 0, closed: 0 }
  return {
    workspace: null, counts: { needs_you: o.needs_you, stuck: 0, working: o.active - o.needs_you - o.review, review: o.review, closed: o.closed, dropped: 0 },
    needs_person: o.needs_you + o.review, active: o.active, truncated: false, by_owner: { [owner]: o },
  }
}
const msg = (id: number, role: string, content: string, extra: Record<string, unknown> = {}) => ({
  id, role, content, provider: role === 'user' ? null : 'demo', model: null, tool_name: null, meta: null, created_at: at(40 - id), ...extra,
})
const THREAD = {
  messages: [
    msg(1, 'user', 'Raise Pro for new customers and update the pricing page.'),
    msg(2, 'tool', 'Started loop L-12: Pricing page refresh', { tool_name: 'start_loop', meta: { ok: true } }),
    msg(3, 'tool', 'Created card #902184: Pricing page refresh', { tool_name: 'create_objective', meta: { ok: true, objective_id: 902184 } }),
    msg(4, 'tool', 'Raised a decision on card #902205', { tool_name: 'raise_decision', meta: { ok: true, decision_id: 9 } }),
    msg(5, 'assistant', 'On it. I changed the price, updated the page copy and opened PR #998. One decision is waiting for you in Needs you.', { meta: { provider_label: 'Claude' } }),
  ],
  drafts: [],
  cards: [{ id: 902184, title: 'Pricing page refresh', status: 'working', summary: null, pr_url: null, updated_at: '', url: '/o/902184' }],
}
const DECISION = {
  id: 9, objective_id: 902205, loop_id: 12, workspace: 'your-org', agent_slug: 'example-cto', source: 'bot', state: 'open', incomplete: false, flags: [],
  briefing: { context: 'The page is ready.', question: 'Approve the pricing change?', options: [], recommended: null, recommended_why: null },
  raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
  created_at: at(12), updated_at: at(12),
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })

window.fetch = (async (input: RequestInfo | URL) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const u = new URL(url, location.origin)
  const p = u.pathname
  if (p === '/api/auth/me') return json({ id: 1, username: 'operator', role: 'admin', workspaces: [{ workspace: 'your-org', role: 'admin' }] })
  if (p === '/api/branding') return json(KIT)
  if (p === '/api/agent-chat/agents') return json({ agents: BOTS, demo: false, providers: { demo: true }, default_provider: null, tool_catalog: [] })
  if (p === '/api/agent-chat/sidebar') return json(SIDEBAR)
  if (p.endsWith('/threads')) return json({ threads: [], max_open: 10 })
  if (p.endsWith('/messages')) return json(p.includes('/example-cto/') ? THREAD : { messages: [], drafts: [], cards: [] })
  if (p === '/api/decisions/9') return json({ decision: DECISION })
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/summary') return json(summaryFor(u.searchParams.get('owner_bot')))
  if (p === '/api/loops') return json({ loops: [], next_before: null })
  return json({ error: 'not in this harness' }, 404)
}) as typeof fetch
// Sessions talk over a socket in the app; the harness has none.
;(window as unknown as { WebSocket: unknown }).WebSocket = class { close() {} send() {} readyState = 3; addEventListener() {} removeEventListener() {} }

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const png = (name: string) => new File([Uint8Array.from(atob(PNG), c => c.charCodeAt(0))], name, { type: 'image/png' })
function drag(type: string, files: File[] = []) {
  const box = document.querySelector('[data-testid="chat-composer"]')
  if (!box) return false
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'dataTransfer', { value: { files, types: ['Files'], dropEffect: 'none' } })
  box.dispatchEvent(ev)
  return true
}
// Drive the composer through the real drag events once the chat is on screen.
if (view === 'drag' || view === 'attached') {
  const t = setInterval(() => {
    if (!document.querySelector('[data-testid="chat-composer"]')) return
    clearInterval(t)
    drag('dragenter')
    if (view === 'attached') drag('drop', [png('pricing-v2.png'), png('screenshot.png')])
  }, 100)
}

/** The app renders pages only once someone is signed in; do the same here. */
function SignedIn({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  return loading || !user ? null : <>{children}</>
}

const path = view === 'runs' ? '/chat/example-cto?view=work' : '/chat/example-cto'
createRoot(document.getElementById('root')!).render(
  <AuthProvider><SignedIn>
    {view === 'branding' ? (
      <div className="mx-auto max-w-[1200px] p-6">
        <h1 className="mb-1 text-title text-primary">Branding</h1>
        <p className="mb-6 text-body-sm text-secondary">Your product name, logos and the one accent colour.</p>
        <BrandingPanel />
      </div>
    ) : (
      <MemoryRouter initialEntries={[path]}>
        <div className="h-screen">
          <Routes>
            <Route path="/chat/:slug" element={<AgentChatPage workspace="your-org" />} />
          </Routes>
        </div>
      </MemoryRouter>
    )}
  </SignedIn></AuthProvider>,
)
