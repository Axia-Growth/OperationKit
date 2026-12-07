/**
 * Fixture harness for the Calm loops screens (obj 902313): a bot's Loops tab
 * (Figma 36:3635) and the loop review, goal vs done (36:3910).
 *
 * Not part of the app bundle (`vite build` builds from index.html only). It
 * mounts the real AgentChatPage and LoopPage with `fetch` answered from the
 * sample data below, so no server is involved and no live data is read. All
 * names and numbers are the design's own sample copy.
 *
 *   npx vite --port 5199
 *   http://localhost:5199/harness/calm-loops.html?theme=dark&path=/chat/example-cto?view=loops
 *   http://localhost:5199/harness/calm-loops.html?theme=light&path=/loops/12   (L-13: a running loop with an open decision)
 *   &full=1 lets the page grow for a full-page screenshot.
 */
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import '../src/index.css'
import type { ReactNode } from 'react'
import { AuthProvider, useAuth } from '../src/context/AuthContext'
import { AgentChatPage } from '../src/components/agent-chat/AgentChatPage'
import { LoopPage } from '../src/components/loop-page/LoopPage'

const now = Date.now()
const min = 60_000
const at = (msAgo: number) => new Date(now - msAgo).toISOString()
const today = (h: number, m: number) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString() }
const daysAgo = (n: number, h = 11, m = 2) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(h, m, 0, 0); return d.toISOString() }

const bot = (slug: string, name: string, avatar: string, colour: string) => ({
  slug, name, file_name: name, description: `${name}`, avatar, colour, knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Sample', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
})
const agents = [
  bot('general', 'General', 'CS', 'pink'),
  bot('example-cto', 'Example CTO', 'AC', 'blue'),
  bot('operation-kit', 'Operation Kit', 'OK', 'grey'),
  bot('example-outbound', 'Example Outbound', 'AO', 'green'),
  bot('example-seo', 'Example SEO', 'AS', 'amber'),
]
const counts = (total: number, p: Record<string, number> = {}) => ({ needs_you: 0, working: 0, queued: 0, review: 0, done: 0, cancelled: 0, total, ...p })
const row = (id: number, p: Record<string, unknown>) => ({
  id, ref: `L-${id}`, url: `/loops/${id}`, workspace: 'your-org', state: 'open', display_status: 'working', status_label: 'Working', health: 'ok',
  stuck_reason: null, owner_bot: 'example-cto', helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', open_decisions: 0,
  latest_update: null, last_activity_at: at(12 * min), last_bot_activity_at: at(12 * min), created_at: daysAgo(3), updated_at: at(12 * min),
  completed_at: null, closed_at: null, card_counts: counts(1), ...p,
})
const update = (body: string, ago: number) => ({ id: 1, at: at(ago), actor_type: 'bot', actor: 'example-cto', kind: 'update', body })
const active = [
  row(41, { title: 'Release checklist automation', goal: 'Bots run the release checklist and report only what failed.', state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', completed_at: today(8, 12), card_counts: counts(4, { done: 4 }) }),
  row(42, { title: 'Pricing page refresh', goal: 'Raise Pro to $59 for new customers and update the pricing page.', card_counts: counts(3, { working: 1, done: 2 }), latest_update: update('Opened PR #998', 12 * min) }),
  row(43, { title: 'Fix flaky checkout test', goal: 'Find and fix why the checkout test fails at random.', card_counts: counts(1, { working: 1 }), latest_update: update('Reproduced the failure', 60 * min), last_bot_activity_at: at(60 * min) }),
]
const closed = [
  row(44, { title: 'Upgrade email provider SDK', goal: 'Move to the new email SDK with no change for customers.', state: 'closed', display_status: 'closed', status_label: 'Closed', closed_at: daysAgo(4), card_counts: counts(2, { done: 2 }) }),
  row(45, { title: 'Mobile composer fix', goal: 'Stop the message box overflowing on small phones.', state: 'closed', display_status: 'closed', status_label: 'Closed', closed_at: daysAgo(3), card_counts: counts(1, { done: 1 }) }),
]
const summary = { workspace: 'your-org', counts: { needs_you: 0, stuck: 0, working: 2, review: 1, closed: 2, dropped: 0 }, needs_person: 1, active: 3, truncated: false }

const PR998 = 'https://github.com/example/app/pull/998'
const loop12 = {
  id: 12, ref: 'L-12', workspace: 'your-org', title: 'PR chores, end to end',
  goal: 'Bots handle routine PR chores themselves (update the branch, wait for checks, merge) instead of telling Operator to click.',
  context: null, state: 'review', display_status: 'review', status_label: 'Complete, waiting for review', health: 'ok', stuck_reason: null, stuck_since: null,
  owner_bot: 'operation-kit', helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', origin_ref: 'chat:501',
  origin_excerpt: 'Stop asking me to press Update branch. Do the PR chores yourselves and tell me when it is merged.',
  origin_why: 'Operator wants routine merges handled without a click from him.',
  card_counts: counts(2, { done: 2 }), open_decisions: 0,
  completion_summary: 'Added a routine-merge step for green, clean PRs. PR #998 merged. Bots now report after merging and only ask you about deploys and anything destructive.',
  completion_outcomes: [
    { criterion: 'Bots update a behind branch and wait for checks', evidence: 'Card #902197 done; PR #998 merged after checks passed.', card_ids: [902197], pr_urls: [PR998] },
    { criterion: 'Bots never ask for a GitHub chore', evidence: 'The chore rule is in every bot prompt; card #902201 checked three wakes.', card_ids: [902201] },
  ],
  completed_at: today(9, 41), closed_at: null, closed_by: null, close_note: null, sent_back_count: 0, created_at: daysAgo(2), updated_at: today(9, 41),
  cards: [
    { id: 902197, title: 'Bots do routine PR chores themselves', status: 'done', group: 'done', needs_you: [], parent_id: null, pr_url: PR998, pr_number: 998, prs: [{ pr_number: 998, pr_url: PR998, repo: 'example/app', state: 'merged' }], final_summary: 'Routine merges run without a click.', inherited_from: null, linked_by: 'bot:operation-kit', linked_at: daysAgo(2), updated_at: today(9, 38) },
    { id: 902201, title: 'Update-branch step', status: 'done', group: 'done', needs_you: [], parent_id: null, pr_url: null, pr_number: null, prs: [], final_summary: 'Checked three wakes: no chore asks.', inherited_from: null, linked_by: 'bot:operation-kit', linked_at: daysAgo(1, 16, 10), updated_at: today(9, 30) },
  ],
  hidden_cards: 0, decisions: [], hidden_decisions: 0, goal_changes: [],
  timeline: { events: [
    { id: 6, loop_id: 12, at: today(9, 41), actor_type: 'bot', actor: 'operation-kit', kind: 'marked_complete', body: 'Routine merges now run without asking.' },
    { id: 5, loop_id: 12, at: today(9, 38), actor_type: 'system', actor: 'loop-sweep', kind: 'card_status', objective_id: 902197, pr_url: PR998, meta: { to: 'done' } },
    { id: 4, loop_id: 12, at: today(8, 52), actor_type: 'person', actor: '1', kind: 'decision_answered', decision_id: 31 },
    { id: 3, loop_id: 12, at: today(8, 50), actor_type: 'bot', actor: 'operation-kit', kind: 'decision_raised', decision_id: 31 },
    { id: 2, loop_id: 12, at: daysAgo(1, 16, 10), actor_type: 'bot', actor: 'operation-kit', kind: 'card_linked', objective_id: 902201 },
    { id: 1, loop_id: 12, at: daysAgo(2), actor_type: 'bot', actor: 'operation-kit', kind: 'created', body: null },
  ], next_before: null },
  viewer: { can_close: true, can_edit: true },
}
const decided = {
  id: 31, objective_id: null, loop_id: 12, workspace: 'your-org', agent_slug: 'operation-kit', source: 'bot', state: 'decided', incomplete: false, flags: [],
  briefing: { context: 'PR #998 is green.', question: 'Merge without a deploy?', options: [
    { key: 'A', label: 'Merge without deploying', pros: ['Ships the fix'], cons: ['Not live until a deploy'], next: 'I merge it.' },
    { key: 'B', label: 'Wait for the next deploy', pros: ['One step'], cons: ['Slower'], next: 'I hold it.' },
  ], recommended: 'A', recommended_why: 'Deploys are yours to run.' },
  raw_note: null, chosen: 'A', decided_by: 'you', decided_at: today(8, 52), decision_note: null, outcome: 'sent', outcome_text: null, thread: [],
  created_at: today(8, 50), updated_at: today(8, 52),
}

// L-13: a running loop with one open decision (the Needs you row and its pop-up).
const loop13 = {
  ...loop12, id: 13, ref: 'L-13', title: 'Pricing page refresh', owner_bot: 'example-cto',
  goal: 'Raise Pro to $59 for new customers and update the pricing page.', context: 'Existing customers keep $49 until renewal.',
  state: 'open', display_status: 'needs_you', status_label: 'Needs you', completion_summary: null, completion_outcomes: null, completed_at: null,
  origin_excerpt: 'Raise Pro for new customers and update the pricing page.', origin_why: null, open_decisions: 1,
  decisions: [{ id: 32, objective_id: null, loop_id: 13, created_at: at(12 * min) }, { id: 33, objective_id: 902433, loop_id: null, created_at: at(8 * min) }],
  card_counts: counts(4, { working: 1, done: 2, needs_you: 1 }),
  cards: [
    { ...loop12.cards[0], id: 902184, title: 'Update the pricing page copy', status: 'working', group: 'working', final_summary: null, prs: [{ pr_number: 998, pr_url: PR998, repo: 'example/app', state: 'open' }] },
    { ...loop12.cards[1], id: 902205, title: 'Change the Pro price', status: 'done', group: 'done' },
    // obj 902452: a card whose decision was raised before it joined the loop (no loop_id): inline too.
    { ...loop12.cards[1], id: 902433, title: 'A blocked reviewer-unverifiable review can be re-run', status: 'review', group: 'needs_you', needs_you: ['decision'], decision_ids: [33], final_summary: null },
  ],
  timeline: { events: [
    { id: 13, loop_id: 13, at: at(12 * min), actor_type: 'bot', actor: 'example-cto', kind: 'decision_raised', decision_id: 32 },
    { id: 12, loop_id: 13, at: at(14 * min), actor_type: 'bot', actor: 'example-cto', kind: 'update', body: 'Changed the price, updated the page copy and opened PR #998.' },
    { id: 11, loop_id: 13, at: daysAgo(0, 9, 14), actor_type: 'bot', actor: 'example-cto', kind: 'created', body: null },
  ], next_before: null },
}
const openDecision = {
  ...decided, id: 32, loop_id: 13, agent_slug: 'example-cto', state: 'open', chosen: null, decided_by: null, decided_at: null, outcome: null,
  briefing: { context: 'A yes or no on raising the Pro plan from $49 to $59. The bot has finished the page and is waiting to publish.', question: 'Approve the pricing change?', options: [
    { key: 'A', label: 'Raise Pro to $59 for new customers', pros: ['About $10 more per new customer; existing plans unchanged'], cons: ['Might slow sign-ups a little'], next: 'I publish the page.' },
    { key: 'B', label: 'Keep Pro at $49 for now', pros: ['No risk to sign-ups'], cons: ['Lower margin while costs go up'], next: 'I revert the price.' },
  ], recommended: 'A', recommended_why: 'Raise to $59 for new customers only. Existing customers keep $49 until they renew.' },
  created_at: at(12 * min), updated_at: at(12 * min),
}

const cardDecision = {
  ...openDecision, id: 33, objective_id: 902433, loop_id: null, agent_slug: 'example-cto',
  briefing: { context: 'The reviewer could not run vitest in its sandbox; CI is green on the same commit.', question: 'Re-run the AI review, or accept the green CI?', options: [
    { key: 'A', label: 'Re-run the review', pros: ['A full review'], cons: ['Another hour'], next: 'I re-run it now.' },
    { key: 'B', label: 'Accept the green CI', pros: ['Ships today'], cons: ['No AI read of the diff'], next: 'I attach the CI run and close.' },
  ], recommended: 'B', recommended_why: 'Same commit, all checks green.' },
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url
  const u = new URL(url, location.origin)
  const p = u.pathname
  // obj 902452: answering an inline decision.
  const decide = /^\/api\/decisions\/(32|33)\/decide$/.exec(p)
  if (decide && init?.method === 'POST') {
    const d = decide[1] === '32' ? openDecision : cardDecision
    return json({ decision: { ...d, state: 'decided', chosen: JSON.parse(String(init.body)).choice }, outcome: 'delivered', outcome_text: 'Sent to Example CTO.', can_reopen: false })
  }
  ;((window as unknown as { __calls: string[] }).__calls ??= []).push(u.pathname + u.search)
  if (p === '/api/auth/me') return json({ id: 1, username: 'operator', role: 'admin' })
  if (p === '/api/sessions') return json({ workspace: 'your-org', sessions: [] })
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/summary') return json(summary)
  if (p === '/api/loops') {
    const s = u.searchParams.get('status') ?? ''
    if (u.searchParams.get('helper_bot')) return json({ loops: [], next_before: null })
    return json({ loops: s.includes('closed') ? closed : active, next_before: null })
  }
  if (p === '/api/loops/12') return json(loop12)
  if (p === '/api/loops/13') return json(loop13)
  if (p === '/api/decisions/32') return json({ decision: openDecision })
  if (p === '/api/decisions/33') return json({ decision: cardDecision })
  if (p === '/api/decisions' && u.searchParams.get('loop_id') === '13') return json({ loop_id: 13, decisions: [openDecision] })
  if (p === '/api/decisions' && u.searchParams.get('loop_id') === '12') return json({ loop_id: 12, decisions: [decided] })
  if (p === '/api/agent-chat/agents') return json({ agents, demo: false, providers: { demo: true }, default_provider: null })
  if (p === '/api/agent-chat/sidebar') return json({ sections: [], bots: {}, max_pins: 12, max_sections: 20 })
  if (p.includes('/threads')) return json({ threads: [], max_open: 10 })
  if (p.includes('/messages')) return json({ messages: [], drafts: [], cards: [] })
  return json({})
}
class NoSocket { readyState = 3; close() {} send() {} addEventListener() {} removeEventListener() {} }
;(window as unknown as { WebSocket: unknown }).WebSocket = NoSocket

// The Bots page cache is bound to the signed-in person: mount it once the sample person is known.
function SignedIn({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  return user ? <>{children}</> : null
}

const path = new URLSearchParams(location.search).get('path') ?? '/chat/example-cto?view=loops'
createRoot(document.getElementById('root')!).render(
  <AuthProvider>
    <SignedIn>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chat/:slug" element={<div className="h-full"><AgentChatPage workspace="your-org" /></div>} />
        <Route path="/loops/:id" element={<div className="h-full"><LoopPage /></div>} />
      </Routes>
    </MemoryRouter>
    </SignedIn>
  </AuthProvider>,
)
