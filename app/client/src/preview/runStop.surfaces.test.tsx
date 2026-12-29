// @vitest-environment jsdom
/**
 * obj 904958: a card the runner stopped at its time or cost limit says so in
 * plain words on every screen (board card, card drawer, card page, loop row),
 * never as an AI review verdict; it is not in Needs you; and an OLD row
 * (verdict `blocked` + the runner's text in the findings) reads the same way.
 * A real `fail` and a real reviewer `blocked` are unchanged.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { runStopOf, type Objective } from '@operationkit/shared'
import { cleanup, render } from '../test/render'
import type { LoopCardView } from '../components/loop-page/loopView'

const TIME_TEXT = 'Wall-clock ceiling reached: 1806s used against a 1800s ceiling. The card was stopped.'
const COST_TEXT = 'Cost ceiling reached: $5.20 spent against a $5.00 ceiling. The card was stopped.'
const TIME_SHOWN = 'Stopped at the 30-minute limit (1806s of 1800s). Not reviewed.'
const COST_SHOWN = 'Stopped at the $5 cost limit ($5.2 of $5 spent). Not reviewed.'

let detail: Record<string, unknown> = {}
vi.mock('../lib/api', () => ({
  api: {
    get: (url: string) => Promise.resolve(url.startsWith('/objectives/') && !url.includes('/progress') && !url.includes('/verification') ? detail : url.includes('/progress') ? { events: [] } : url.startsWith('/decisions') ? { decisions: [] } : []),
    post: () => Promise.resolve({}), patch: vi.fn(), del: vi.fn(),
  },
  ApiError: class extends Error {},
}))
vi.mock('../components/loop-page/cardLoops', () => ({ useCardLoop: () => null }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../components/session-viewer/SpendPanel', () => ({ SpendPanel: () => null }))

const { PreviewCard, cardChipOf } = await import('./PreviewCard')
const { BoardCardDrawer, needsYouReasonText } = await import('./BoardCardDrawer')
const { boardLaneOf, reviewNeedsPerson, cardRunStop } = await import('../lib/boardColumns')
const { BriefPanel } = await import('../components/session-viewer/BriefPanel')
const { LoopCardsSection } = await import('../components/loop-page/LoopCardsSection')

function card(extra: Record<string, unknown> = {}): Objective {
  return {
    id: 904927, title: 'Goal pages: decision shown once', status: 'review', session_id: null, workspace: 'operationkit',
    project: 'operationkit', parent_id: null, has_blockers: 0, assigned_usernames: [], created_by_username: 'admin',
    pr_url: 'https://github.com/your-org/operationkit/pull/1271', pr_number: 1271,
    ai_review_verdict: null, ai_review_findings: null,
    updated_at: new Date(Date.now() - 12 * 60_000).toISOString(), created_at: '2026-12-22 15:00:00', ...extra,
  } as unknown as Objective
}
/** What the server sends: the stored fields plus the derived `run_stop`. */
const served = (extra: Record<string, unknown>): Objective => {
  const o = card(extra)
  return { ...o, run_stop: runStopOf(o) } as Objective
}
const newTime = () => served({ blocked_reason: 'time-limit', stop_detail: TIME_TEXT, has_blockers: 1 })
const newCost = () => served({ blocked_reason: 'cost-limit', stop_detail: COST_TEXT, has_blockers: 1 })
const oldTime = () => served({ ai_review_verdict: 'blocked', ai_review_findings: TIME_TEXT, has_blockers: 1 })
/** An older payload with no derived field: the client reads it through the same shared rule. */
const oldTimeRaw = () => card({ ai_review_verdict: 'blocked', ai_review_findings: TIME_TEXT, has_blockers: 1 })
const realBlocked = () => served({ ai_review_verdict: 'blocked', ai_review_findings: '# AI Review Findings\n- [BLOCKED] c1: preview would not load' })
const realFail = () => served({ ai_review_verdict: 'fail', ai_review_findings: '# AI Review Findings\n- [FAIL] c1: broken' })

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
afterEach(cleanup)

describe('board lane and chip', () => {
  for (const [name, make, label, text] of [
    ['time limit, new row', newTime, 'Stopped at time limit', TIME_SHOWN],
    ['cost limit, new row', newCost, 'Stopped at cost limit', COST_SHOWN],
    ['time limit, old row', oldTime, 'Stopped at time limit', TIME_SHOWN],
    ['time limit, old row, payload without run_stop', oldTimeRaw, 'Stopped at time limit', TIME_SHOWN],
  ] as const) {
    it(`${name}: not in Needs you, not "Ready for review", chip says the stop`, () => {
      const o = make()
      expect(cardRunStop(o)?.text).toBe(text)
      expect(reviewNeedsPerson(o)).toBe(false)
      expect(boardLaneOf(o)).toBe('working')
      expect(cardChipOf(o)).toEqual({ tone: 'warn', label, title: text })
    })
  }

  it('a real reviewer blocked and a real fail on a person\'s card stay in Needs you with their own chip', () => {
    for (const o of [realBlocked(), realFail()]) {
      expect(cardRunStop(o)).toBeNull()
      expect(reviewNeedsPerson(o)).toBe(true)
      expect(boardLaneOf(o)).toBe('needs')
      expect(cardChipOf(o).label).toBe('Needs you')
    }
  })

  it('a secret or an open decision on a limit-stopped card still puts it in Needs you', () => {
    expect(boardLaneOf({ ...newTime(), needs_secret: [{ name: 'ACME_KEY' }] } as unknown as Objective)).toBe('needs')
    expect(boardLaneOf({ ...newTime(), has_open_decision: true } as unknown as Objective)).toBe('needs')
  })

  it('the board card face shows the stop chip and never the word blocked', async () => {
    const r = await render(<PreviewCard objective={oldTime()} onOpen={() => {}} onChangeStatus={() => {}} />)
    const el = r.container.querySelector<HTMLElement>('[data-testid="board-card"]')!
    expect(el.textContent).toContain('Stopped at time limit')
    expect(el.textContent).not.toMatch(/blocked|needs you|Ready for review/i)
  })
})

describe('card drawer', () => {
  it('shows the stop in plain words and says nothing is needed', async () => {
    const o = oldTime()
    detail = { ...o }
    await render(<BoardCardDrawer objective={o} subCards={[]} onClose={vi.fn()} onChangeStatus={vi.fn()} onOpenFull={vi.fn()} />)
    await settle()
    const stop = document.querySelector<HTMLElement>('[data-testid="drawer-run-stop"]')!
    expect(stop.getAttribute('data-stop')).toBe('time_limit')
    expect(stop.textContent).toContain(TIME_SHOWN)
    expect(stop.textContent).toContain('This is not an AI review result. Nothing is needed from you.')
    expect(document.querySelector('[data-testid="card-drawer"]')!.textContent).not.toContain('The AI review could not check the work')
  })

  it('in Needs you for another reason, the reasons list leads with the stop, not "AI review could not check" or "bot is blocked"', () => {
    const lines = needsYouReasonText({ ...oldTime(), needs_secret: [{ name: 'ACME_KEY', reason: 'x' }] } as unknown as Objective)
    expect(lines[0]).toBe(TIME_SHOWN)
    expect(lines.join(' ')).not.toMatch(/could not check the work|bot is blocked/)
    expect(needsYouReasonText(realBlocked())).toContain('The AI review could not check the work. Look at it yourself.')
  })
})

describe('card page (Brief)', () => {
  const q = (c: HTMLElement, id: string) => c.querySelector<HTMLElement>(`[data-testid="${id}"]`)

  it('an old row: the stop card with "Not reviewed", and the runner text is not shown as AI review findings', async () => {
    const { container } = await render(<BriefPanel objective={oldTime()} reviews={[]} prs={[]} />)
    const stop = q(container, 'run-stop-card')!
    expect(stop.textContent).toContain('Stopped at time limit')
    expect(stop.textContent).toContain('Not reviewed')
    expect(stop.textContent).toContain(TIME_SHOWN)
    expect(container.textContent).not.toContain('AI review findings')
    expect(container.textContent).not.toMatch(/Blocked/)
  })

  it('a new cost-limit row with an earlier real fail: the stop card AND the fail findings', async () => {
    const o = served({ blocked_reason: 'cost-limit', stop_detail: COST_TEXT, ai_review_verdict: 'fail', ai_review_findings: '- [FAIL] c1: broken' })
    const { container } = await render(<BriefPanel objective={o} reviews={[]} prs={[]} />)
    expect(q(container, 'run-stop-card')!.textContent).toContain(COST_SHOWN)
    expect(container.textContent).toContain('AI review findings')
    expect(container.textContent).toContain('Fail')
  })

  it('a real reviewer blocked: no stop card, findings shown with the Blocked badge as before', async () => {
    const { container } = await render(<BriefPanel objective={realBlocked()} reviews={[]} prs={[]} />)
    expect(q(container, 'run-stop-card')).toBeNull()
    expect(container.textContent).toContain('AI review findings')
    expect(container.textContent).toContain('Blocked')
  })
})

describe('loop page card row', () => {
  const row = (over: Partial<LoopCardView>): LoopCardView => ({
    id: 1, title: 'A card', status: 'review', group: 'bots_handling', needs_you: [], parent_id: null,
    pr_url: null, pr_number: null, prs: [], final_summary: null, inherited_from: null, linked_by: null, linked_at: null, updated_at: null,
    ...over,
  } as LoopCardView)

  it('shows the stop chip and sentence instead of "Review"; a card with no stop keeps its status chip', async () => {
    const stop = runStopOf(oldTimeRaw())
    const { container } = await render(
      <MemoryRouter>
        <LoopCardsSection loopId={63} hiddenCards={0} canEdit={false} onChanged={() => {}} cards={[
          row({ id: 1, bots_handling: 'limit_stop', run_stop: stop }),
          row({ id: 2, group: 'review', run_stop: null }),
        ]} />
      </MemoryRouter>,
    )
    const r1 = container.querySelector<HTMLElement>('[data-testid="loop-card"][data-card-id="1"]')!
    expect(r1.querySelector('[data-testid="loop-card-stop"]')?.textContent).toBe('Stopped at time limit')
    expect(r1.querySelector('[data-testid="loop-card-stop-reason"]')?.textContent).toBe(TIME_SHOWN)
    expect(r1.querySelector('[data-testid="loop-card-status"]')).toBeNull()
    const r2 = container.querySelector<HTMLElement>('[data-testid="loop-card"][data-card-id="2"]')!
    expect(r2.querySelector('[data-testid="loop-card-stop"]')).toBeNull()
    expect(r2.querySelector('[data-testid="loop-card-status"]')).not.toBeNull()
  })
})
