// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

/* obj 902452 — a card that waits on a decision shows that decision FIRST, above
   the goal, with its question and one button per option. Operator opened #902433
   from Needs you and found no question and no way to answer; the board's card
   drawer must never do that. Answering uses the same decide route as the full
   card page, and the decision leaves the drawer at once. */

const card = {
  id: 902433, title: 'A blocked reviewer-unverifiable review can be re-run', status: 'review', workspace: 'operationkit',
  session_id: null, parent_id: null, ai_review_verdict: 'blocked', has_blockers: 0,
  bot_owner: 'operation-kit-dev', bot_owner_name: 'Operation Kit Dev', assigned_usernames: [],
  created_at: '2026-12-05T09:00:00Z', updated_at: '2026-12-06T09:14:00Z',
} as unknown as Objective

const decision = {
  id: 41, objective_id: 902433, loop_id: 5, workspace: 'operationkit', agent_slug: 'operation-kit-dev', source: 'bot', state: 'open',
  incomplete: false, flags: [], raw_note: null, chosen: null, thread: [], created_at: '2026-12-06 09:00:00', updated_at: '2026-12-06 09:00:00',
  briefing: {
    context: 'The reviewer could not run vitest in its sandbox. CI is green on the same commit.',
    question: 'Re-run the review, or accept the green CI?',
    options: [
      { key: 'A', label: 'Re-run the review', pros: [], cons: [], next: 'I re-run it.' },
      { key: 'B', label: 'Accept the green CI', pros: [], cons: [], next: 'I attach the CI run.' },
    ],
    recommended: 'B', recommended_why: 'Same commit.',
  },
}

const verification = { objective_id: 902433, status: 'review', prs: [{ number: 77, url: 'https://github.com/acme/app/pull/77', repo: 'acme/app', title: 'The work', state: 'open', checks: { state: 'failed', failed: ['gate'], pending: [], merge_state: 'BLOCKED', checked_at: '2026-12-11T06:00:00Z' } }], review: { verdict: 'fail', findings: '[FAIL] The export button does nothing.', findings_truncated: false, pending: false, iteration: 1, head_sha: null }, artifact: { exists: true, preview: '# Delivered', truncated: false, size: 11, modified_at: null } }

const posts: Array<{ url: string; body: unknown }> = []
const apiGet = vi.fn((url: string): Promise<unknown> => {
  if (url === '/objectives/902433') return Promise.resolve({ ...card, completion_goal: 'Make a blocked review re-runnable.' })
  if (url.startsWith('/objectives/902433/progress')) return Promise.resolve({ events: [] })
  if (url.startsWith('/decisions?objective_id=902433')) return Promise.resolve({ decisions: [decision] })
  if (url === '/decisions/41') return Promise.resolve({ decision })
  if (url === '/objectives/902433/verification') return Promise.resolve(verification)
  return Promise.resolve({})
})
const apiPost = vi.fn((url: string, body: unknown): Promise<unknown> => {
  posts.push({ url, body })
  return Promise.resolve({ decision: { ...decision, state: 'decided', chosen: 'B' }, outcome: 'delivered', outcome_text: 'Sent.', can_reopen: false })
})
vi.mock('../lib/api', () => ({
  api: { get: (url: string) => apiGet(url), post: (url: string, body: unknown) => apiPost(url, body) },
  ApiError: class ApiError extends Error {},
}))
vi.mock('../components/loop-page/cardLoops', () => ({ useCardLoop: () => null }))
vi.mock('../context/nav', () => ({ useNavigate: () => vi.fn() }))

const { BoardCardDrawer } = await import('./BoardCardDrawer')

const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)) })

afterEach(async () => {
  await cleanup()
  posts.length = 0
})

async function open() {
  await render(
    <MemoryRouter>
      <BoardCardDrawer objective={card} onClose={vi.fn()} onChangeStatus={vi.fn()} onOpenFull={vi.fn()} />
    </MemoryRouter>,
  )
  await settle()
}

describe('BoardCardDrawer — the pending decision is pinned above the goal (obj 902452)', () => {
  it('shows the question, its context and one button per option, before the goal', async () => {
    await open()
    const pinned = document.querySelector<HTMLElement>('[data-testid="drawer-decision"]')!
    expect(pinned).toBeTruthy()
    expect(pinned.querySelector('[data-testid="inline-decision-question"]')!.textContent).toBe('Re-run the review, or accept the green CI?')
    expect(pinned.querySelector('[data-testid="inline-decision-context"]')!.textContent).toContain('could not run vitest')
    expect([...pinned.querySelectorAll('[data-testid="inline-decision-option"]')].map(b => b.getAttribute('data-key'))).toEqual(['A', 'B'])
    const goal = document.querySelector('[data-testid="drawer-goal"]')!
    expect(goal.textContent).toBe('Make a blocked review re-runnable.')
    expect(pinned.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('answering posts to the same decide route as the card page and the decision leaves', async () => {
    await open()
    const b = document.querySelector('[data-testid="drawer-decision"] [data-testid="inline-decision-option"][data-key="B"]')
    await click(b)
    await settle()
    expect(posts).toEqual([{ url: '/decisions/41/decide', body: { choice: 'B' } }])
    expect(document.querySelector('[data-testid="drawer-decision"] [data-testid="inline-decision"]')).toBeNull()
  })
})

describe('BoardCardDrawer — the verification strip (obj 902848)', () => {
  it('shows the card\'s PR, checks, AI review and ARTIFACT.md in the drawer, compact first and expandable', async () => {
    await open()
    const strip = document.querySelector<HTMLElement>('[data-testid="verification-strip"]')!
    expect(strip).toBeTruthy()
    expect(apiGet.mock.calls.filter(c => String(c[0]).includes('/verification')).map(c => c[0])).toEqual(['/objectives/902433/verification'])
    expect([...strip.querySelectorAll('[data-chip]')].map(c => c.textContent)).toEqual(['PR 77 open, not merged', '1 check failed', 'AI review failed', 'ARTIFACT.md'])
    expect(strip.querySelector('[data-testid="verification-details"]')).toBeNull()
    await click(strip.querySelector('[data-testid="verification-toggle"]'))
    expect(strip.querySelector('[data-testid="verification-findings"]')!.textContent).toBe('[FAIL] The export button does nothing.')
    expect(strip.querySelector('[data-testid="verification-artifact-preview"]')!.textContent).toContain('Delivered')
    // The drawer's own moves are unchanged; the strip adds no action of its own beyond "Check again".
    expect([...strip.querySelectorAll('button')].map(b => b.textContent?.trim())).toEqual(['Hide details', 'Check again'])
  })
})
