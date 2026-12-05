/**
 * Fixture harness for the Calm app shell + Needs you home (obj 902311).
 *
 * Not part of the app bundle — `vite build` builds from index.html only. It
 * mounts the REAL <App /> (sidebar, top bar, Needs you, the decision pop-up)
 * at /needs-you with window.fetch answered from the sample data below, so the
 * screens can be screenshotted with no server and no live data:
 *
 *   npx vite --port 5199
 *   http://localhost:5199/harness/calm-shell.html?theme=dark
 *     &brand=clay     the Clay alternate brand (accent swap only)
 *     &open=1         open the first decision's pop-up
 *     &loops=0        loops switched off (decisions only)
 *
 * Every name, number and sentence here is made up for the screenshot.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LucideProvider } from 'lucide-react'
import { deriveAccent } from '@operationkit/shared'
import '../src/index.css'
import App from '../src/App'
import { invalidateBranding, DEFAULT_BRANDING, type Branding } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'
import stacked from '../src/assets/brand/stacked.svg'
import stackedDark from '../src/assets/brand/stacked-dark.svg'

const params = new URLSearchParams(location.search)
const clay = params.get('brand') === 'clay'
const loopsOn = params.get('loops') !== '0'
const openFirst = params.get('open') === '1'

const tokens = clay
  ? { ...DEFAULT_BRANDING.tokens, accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentFg: deriveAccent('#C8643F').fg, accentTint: '#d977571f', accentText: '#b75939' } as typeof DEFAULT_BRANDING.tokens
  : DEFAULT_BRANDING.tokens
const KIT: Branding = {
  ...DEFAULT_BRANDING,
  tokens,
  icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark,
  stacked_url: stacked, stacked_dark_url: stackedDark,
}

const now = Date.now()
const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString()

const pricingLoop = { id: 41, title: 'Pricing page refresh', state: 'open', workspace: 'studio', owner_bot: 'studio-cto', owner_bot_name: 'Studio CTO' }
const recapLoop = { id: 42, title: 'Q4 recap', state: 'open', workspace: 'studio', owner_bot: 'general', owner_bot_name: 'General' }

function decision(id: number, over: Record<string, unknown>) {
  return {
    id, objective_id: null, loop_id: null, workspace: 'studio', agent_slug: null, source: 'bot', state: 'open', incomplete: false, flags: [],
    raw_note: null, chosen: null, decided_by: null, decided_at: null, decision_note: null, outcome: null, outcome_text: null, thread: [],
    created_at: iso(12), updated_at: iso(12), ...over,
  }
}

let queue = [
  {
    decision: decision(1, {
      loop_id: 41,
      agent_slug: 'studio-cto',
      created_at: iso(12),
      briefing: {
        context: 'A yes or no on raising the Pro plan from $49 to $59. The bot has finished the page and is waiting to publish.',
        question: 'Approve the pricing change?',
        options: [
          { key: 'A', label: 'Raise Pro to $59 for new customers', pros: ['About $10 more per new customer; existing plans unchanged'], cons: ['Might slow sign-ups a little'], next: 'The new page goes live and PR #998 merges.' },
          { key: 'B', label: 'Keep Pro at $49 for now', pros: ['No risk to sign-ups'], cons: ['Lower margin while costs go up'], next: 'The page keeps $49; the copy changes still ship.' },
        ],
        recommended: 'A',
        recommended_why: 'Raise to $59 for new customers only. Existing customers keep $49 until they renew.',
      },
    }),
    card: null,
    loop: pricingLoop,
    urgency: 'blocking',
  },
  {
    decision: decision(2, {
      loop_id: 42,
      agent_slug: 'general',
      created_at: iso(40),
      briefing: {
        context: 'Draft is ready. 214 recipients, sends at 9:30 AM.',
        question: 'Send the Q4 recap to the client list?',
        options: [
          { key: 'A', label: 'Send at 9:30 AM', pros: ['Lands before the morning calls'], cons: ['No second read'], next: 'It sends on schedule.' },
          { key: 'B', label: 'Hold for a second read', pros: ['One more check of the numbers'], cons: ['Sends tomorrow'], next: 'I ask you to read it at 3 PM.' },
        ],
        recommended: 'A',
        recommended_why: 'The numbers were checked against the board yesterday.',
      },
    }),
    card: null,
    loop: recapLoop,
    urgency: 'running',
  },
  {
    decision: decision(3, {
      objective_id: 902205,
      agent_slug: 'operation-kit',
      created_at: iso(95),
      briefing: {
        context: 'Two routine PRs are green and up to date. The deploy is a separate step.',
        question: 'Merge the two routine PRs without deploying?',
        options: [
          { key: 'A', label: 'Merge now, deploy later', pros: ['Clears the queue'], cons: ['Live site stays on the old build'], next: 'I merge both and report.' },
          { key: 'B', label: 'Wait and do both together', pros: ['One change window'], cons: ['PRs may fall behind main'], next: 'I keep them up to date until you deploy.' },
        ],
        recommended: 'A',
        recommended_why: 'Merging is reversible and keeps the branches from going stale.',
      },
    }),
    card: { id: 902205, title: 'Routine PR chores', status: 'review', workspace: 'studio', project: null, bot: 'operation-kit', bot_name: 'Operation Kit' },
    loop: null,
    urgency: 'running',
  },
]

function loop(id: number, over: Record<string, unknown>) {
  return {
    id, ref: `L-${id}`, url: `/loops/${id}`, workspace: 'studio', title: '', goal: '', state: 'open', display_status: 'working', status_label: 'Working',
    health: 'ok', stuck_reason: null, owner_bot: 'studio-cto', helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat',
    card_counts: { needs_you: 0, working: 2, queued: 0, review: 0, done: 1, cancelled: 0 }, open_decisions: 0,
    latest_update: null, last_activity_at: iso(12), last_bot_activity_at: iso(12), created_at: iso(3000), updated_at: iso(12),
    completed_at: null, closed_at: null, ...over,
  }
}
const readyLoops = [
  loop(43, { title: 'PR chores, end to end', goal: 'bots update branches, wait for checks and merge routine PRs without asking you.', state: 'review', display_status: 'review', status_label: 'Waiting for review', owner_bot: 'operation-kit', completed_at: iso(30), card_counts: { needs_you: 0, working: 0, queued: 0, review: 0, done: 3, cancelled: 0 } }),
  loop(44, { title: 'Homepage story copy audit', goal: 'rewrite the homepage so it tells the customer story, not a feature list.', state: 'review', display_status: 'review', status_label: 'Waiting for review', owner_bot: 'studio-seo', completed_at: iso(1500), card_counts: { needs_you: 0, working: 0, queued: 0, review: 0, done: 2, cancelled: 0 } }),
]
const runningLoops = [
  loop(41, { title: 'Pricing page refresh', goal: 'raise Pro to $59 for new customers and update the pricing page.', latest_update: { id: 1, at: iso(12), actor_type: 'bot', actor: 'studio-cto', kind: 'update', body: 'Opened PR #998.' } }),
  loop(45, { title: 'December outbound sequence', goal: 'a 3-step cold email sequence for December.', owner_bot: 'studio-outbound', last_activity_at: iso(120), card_counts: { needs_you: 0, working: 3, queued: 1, review: 0, done: 1, cancelled: 0 }, latest_update: { id: 2, at: iso(120), actor_type: 'bot', actor: 'studio-outbound', kind: 'update', body: 'Drafted step 2.' } }),
]
const agents = [
  { slug: 'general', name: 'General' },
  { slug: 'studio-cto', name: 'Studio CTO' },
  { slug: 'operation-kit', name: 'Operation Kit' },
  { slug: 'studio-outbound', name: 'Studio Outbound' },
  { slug: 'studio-seo', name: 'Studio SEO' },
]

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const realFetch = window.fetch.bind(window)
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith('/api/')) return realFetch(input, init)
  const path = url.slice(4)
  const method = init?.method ?? 'GET'
  if (path === '/auth/me') return json({ id: 1, username: 'operator', role: 'admin', workspaces: [{ workspace: 'studio', role: 'admin' }] })
  if (path === '/workspaces') return json({ workspaces: [{ slug: 'studio', name: 'Studio' }] })
  if (path === '/decisions/queue/count') return json({ count: queue.length })
  if (path === '/decisions/queue') return json({ items: queue, count: queue.length, cleared: 0 })
  if (path.startsWith('/decisions/queue/history')) return json({ items: [] })
  const decide = path.match(/^\/decisions\/(\d+)\/decide$/)
  if (decide && method === 'POST') {
    const id = Number(decide[1])
    const it = queue.find(q => q.decision.id === id)!
    const body = JSON.parse(String(init?.body ?? '{}'))
    queue = queue.filter(q => q.decision.id !== id)
    return json({ decision: { ...it.decision, state: 'decided', chosen: body.choice }, outcome: 'delivered', outcome_text: `You chose ${body.choice}. Sent to the bot.`, can_reopen: false })
  }
  if (path === '/loops/status') return json({ enabled: loopsOn })
  if (path.startsWith('/loops/summary')) return json({ workspace: null, counts: { needs_you: 1, stuck: 0, working: 4, review: 2, closed: 11, dropped: 0 }, needs_person: 3, active: 7, truncated: false })
  if (path.startsWith('/loops?')) return json({ loops: path.includes('status=review') ? readyLoops : runningLoops, next_before: null })
  if (path === '/agent-chat/agents') return json({ agents, demo: false, providers: {}, default_provider: null })
  if (path.startsWith('/alerts')) return json({ alerts: [], unacked_count: 0 })
  return json({ error: 'not in the harness' }, 404)
}

void invalidateBranding(KIT)
history.replaceState(null, '', '/needs-you')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LucideProvider strokeWidth={1.75}>
      <App />
    </LucideProvider>
  </StrictMode>,
)

if (openFirst) {
  const tryOpen = () => {
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="decision-item"] button[aria-label^="Review"]')
    if (btn) btn.click()
    else setTimeout(tryOpen, 100)
  }
  setTimeout(tryOpen, 300)
}
