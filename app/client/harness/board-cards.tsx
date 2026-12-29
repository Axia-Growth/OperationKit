/**
 * Fixture harness for the board card (obj 902553): the ONE shared card in all
 * five board lanes, side by side at the board's lane width, with the hard cases
 * Operator hit (a long bot owner name, a repo, sub-cards, a live session, a PR).
 *
 * Not part of the app bundle — `vite build` builds from index.html only.
 * `window.fetch` is stubbed, so no server is involved and every name is sample copy.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/board-cards.html?theme=dark
 *     &width=288   lane width in px (default 288, the narrowest the board draws)
 *     &lane=working  show that one lane only (a phone-width shot)
 *     &drawer=<id> also open that card's drawer (obj 902850: 902301 waits for a seat)
 */
import { MemoryRouter } from 'react-router-dom'
import { createRoot } from 'react-dom/client'
import type { Objective } from '@operationkit/shared'
import '../src/index.css'
import '../src/preview/preview.css'
import { PreviewCard } from '../src/preview/PreviewCard'
import { BoardCardDrawer } from '../src/preview/BoardCardDrawer'
import { BOARD_LANES, LANE_META, boardLaneOf, type BoardLane } from '../src/lib/boardColumns'

const params = new URLSearchParams(location.search)
const width = Number(params.get('width') ?? 288)
const onlyLane = params.get('lane')
const drawerId = Number(params.get('drawer') ?? 0)

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
window.fetch = (async (input: RequestInfo | URL) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const p = new URL(raw, location.origin).pathname
  if (p === '/api/loops/status') return json({ enabled: true })
  if (p === '/api/loops/by-card') return json({ cards: { 901745: { id: 12, title: 'Knowledge base update', display_status: 'open' } } })
  if (p === '/api/agent-chat/agents') return json({ agents: [] })
  return json({})
}) as typeof fetch

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString().replace('T', ' ').slice(0, 19)
const PR = 'https://github.com/example/app/pull/1088'
const card = (id: number, title: string, status: Objective['status'], minAgo: number, extra: Partial<Objective> & Record<string, unknown> = {}): Objective => ({
  id, title, description: '', status, agent_context: 'general', workspace: 'operationkit', project: null, parent_id: null,
  session_id: null, last_session_summary: null, session_count: 1, total_cost_usd: 0, has_blockers: 0, assigned_usernames: [],
  created_by_username: 'admin', owner_bot: null, pr_url: null, pr_number: null, created_at: ago(minAgo + 600), updated_at: ago(minAgo), ...extra,
} as unknown as Objective)

const bot = (name: string) => ({ owner_bot: name, bot_owner: name, bot_owner_name: name })
const kids = (parent: number, n: number) => Array.from({ length: n }, (_, i) =>
  card(parent * 10 + i, `worker: sub-task ${i + 1}`, i === 0 ? 'done' : 'working', 20, { parent_id: parent }))

const CARDS: { o: Objective; children?: Objective[] }[] = [
  { o: card(902201, 'Weekly board summary for Operator', 'planning', 30, bot('General')) },
  { o: card(902199, 'Redesign the settings page so every panel uses the same spacing, headings and save bar', 'queue', 90, { project: 'operationkit' }) },
  { o: card(902197, 'Bots do routine PR chores themselves', 'working', 5, { ...bot('Operation Kit Dev'), session_id: 'sess-1', project: 'operationkit', pr_url: PR, pr_number: 1088 }), children: kids(902197, 3) },
  // Waiting on the system, not on a person (obj 902850): Working lane, plain words on the chip.
  { o: card(902301, 'Import the October call notes', 'working', 4, { ...bot('Operation Kit Dev'), runtime_wait: { state: 'waiting_for_seat', reason: 'Every Claude account is busy or at its limit. This card starts again on its own when one is free.', since: ago(4) } }) },
  { o: card(902302, 'Tidy the pricing table copy', 'review', 2, { ...bot('Example CTO'), runtime_wait: { state: 'retrying', reason: 'The AI service was overloaded. Trying again on its own (attempt 2 of 4).', since: ago(2) } }) },
  { o: card(902303, 'Rebuild the search index', 'review', 9, { ...bot('Operation Kit Dev'), runtime_wait: { state: 'blocked', reason: 'The server disk is full. This card starts again on its own when space is back.', since: ago(9) } }) },
  { o: card(902184, 'Pricing page refresh', 'ai_review', 12, bot('Example CTO')) },
  // obj 904958: stopped by the runner at its 30-minute limit. An OLD row (verdict `blocked` + the runner's text in the findings): not a review result, not an ask.
  { o: card(904927, 'Goal pages: decision shown once, plain summary', 'review', 7, { ...bot('Operation Kit Dev'), has_blockers: 1, ai_review_verdict: 'blocked', ai_review_findings: 'Wall-clock ceiling reached: 1806s used against a 1800s ceiling. The card was stopped.', project: 'operationkit', pr_url: PR, pr_number: 1088 }) },
  { o: card(901745, 'Read-only visual map of workflows, styled like the workflow canvas in Twenty (PR only)', 'review', 12, { ...bot('Operation Kit Dev'), ai_review_verdict: 'fail', project: 'operationkit', pr_url: PR, pr_number: 1088 }), children: kids(901745, 2) },
  { o: card(902205, 'Approve the pricing change', 'review', 40, { has_blockers: 1, assigned_usernames: ['admin'] }) },
  { o: card(902196, 'PR chores, end to end', 'review', 70, { ...bot('Operation Kit Dev'), ai_review_verdict: 'pass', pr_url: PR, pr_number: 1088, project: 'operationkit' }) },
  { o: card(902170, 'Homepage copy audit', 'review', 300, { assigned_usernames: ['someone-with-a-very-long-username'], ai_review_verdict: 'pass' }) },
  { o: card(902150, 'Fix mobile composer overflow', 'done', 3000, { ...bot('Operation Kit Dev'), pr_url: PR, pr_number: 1088 }) },
  { o: card(902149, 'Seat rotation settings', 'done', 4000, { assigned_usernames: ['admin'] }) },
]

const noop = () => {}
function Lane({ lane }: { lane: BoardLane }) {
  const cards = CARDS.filter(c => boardLaneOf(c.o, c.children) === lane)
  return (
    <section className="cc-ws-col shrink-0 overflow-hidden" style={{ width }} data-status={lane}>
      <div className="px-5 pb-2 pt-3 text-label text-primary">{LANE_META[lane].label} <span className="text-tertiary">{cards.length}</span></div>
      <div className="space-y-2 px-2 pb-3">
        {cards.map(c => (
          <PreviewCard key={c.o.id} objective={c.o} lane={lane} children={c.children} onOpen={noop} onChangeStatus={noop} />
        ))}
      </div>
    </section>
  )
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <div className="flex items-start gap-3 p-4" data-testid="harness">
      {BOARD_LANES.filter(l => !onlyLane || l === onlyLane).map(l => <Lane key={l} lane={l} />)}
    </div>
    {CARDS.filter(c => c.o.id === drawerId).map(c => (
      <BoardCardDrawer key={c.o.id} objective={c.o} subCards={c.children ?? []} onClose={noop} onChangeStatus={noop} onOpenFull={noop} />
    ))}
  </MemoryRouter>,
)
