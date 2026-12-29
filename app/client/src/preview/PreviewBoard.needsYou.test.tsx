// @vitest-environment jsdom
/**
 * obj 900669 — Operator's walkthrough: "the header says two things need me, but
 * many more cards sit in the needs-you stage". The board header's "need you"
 * count and the Needs You column used to be guaranteed the same set, and a
 * card an agent is still running on is not in it (that part still holds:
 * see the lane-membership tests below, unaffected by this file's other
 * change).
 *
 * obj 902312 (Calm redesign): the old Needs You column is now two lanes — an
 * ORANGE "Needs you" (the person must decide or unblock: failed / blocked AI
 * review, a blocker, a missing secret, a job that asked) and a VIOLET "Ready for
 * review" (finished work waiting for the person).
 *
 * obj 904952: the header no longer shows its own lane-length badges. It now
 * shows the ONE shared Needs-you total (decisions + cards to sign off + goals
 * to close, GET /api/needs-you/count) — the same number the sidebar, Goals
 * page and Notifications show (admin's 2026-12-22 design review: sidebar 6,
 * Board 59, Goals 39, Notifications 60 — four different answers). This
 * deliberately retires the old header==lane equality: the header can now
 * differ from what sits in the Needs you / Ready for review lanes below it
 * (e.g. a decision on a `working` card, or a goal with no card on this board,
 * is in the shared total but not in either lane) — the PR description for
 * obj 904952 spells out this tradeoff for review.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { Objective, User, Workspace } from '@operationkit/shared'

// Hoisted above vi.mock factories' first call (they run lazily on import).
let mockObjectives: Objective[] = []

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

// ── Mocks ────────────────────────────────────────────────────────────────────

// Control which user is returned from useAuth.
let mockUser: User = {
  id: 1,
  username: 'operator',
  role: 'admin',
  workspaces: [],
  created_at: '2026-01-01T00:00:00Z',
}

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser, loading: false }),
}))

vi.mock('../context/nav', () => ({
  useNavigate: () => vi.fn(),
  NavContext: { Provider: ({ children }: { children: React.ReactNode }) => children },
}))

vi.mock('../hooks/useObjectives', () => ({
  useObjectives: () => ({
    objectives: mockObjectives, loading: false, error: null, connectionState: 'connected',
    changeStatus: vi.fn(), createObjective: vi.fn(), updateObjective: vi.fn(),
    deleteObjective: vi.fn(), doneObjectives: [], doneLoading: false,
    doneLoaded: true, doneHasMore: false, loadMoreDone: vi.fn(),
  }),
}))

vi.mock('../hooks/useProjects', () => ({
  ALL_ORGS: '*',
  useProjects: () => ({
    projects: [], loading: false, refresh: vi.fn(),
    createProject: vi.fn(), renameProject: vi.fn(), deleteProject: vi.fn(),
  }),
}))

vi.mock('../hooks/useWorkspaces', () => ({
  invalidateWorkspacesCache: vi.fn(),
  useWorkspaces: () => ({
    workspaces: [
      { slug: 'example', name: 'Example', short_label: 'Example' },
      { slug: 'example2', name: 'Example3', short_label: 'GF' },
    ],
    slugs: ['example', 'example2'],
    loading: false,
    refresh: vi.fn(),
    labelOf: (s: string) => s,
    shortOf: (s: string) => s,
    badgeOf: () => null,
    agentPoolOf: () => [],
  }),
}))

vi.mock('../hooks/useSlashSearch', () => ({
  useSlashSearch: () => [false, vi.fn()] as [boolean, (v: boolean) => void],
}))

vi.mock('../hooks/useMediaQuery', () => ({
  useIsBoardMobile: () => false,
}))

// obj 904952: the header's NeedsYouPartsStrip reads GET /api/needs-you/count
// directly, independent of the board's own card list.
let mockNeedsYouCount: { total: number; parts: { decisions: number; cards: number; goals: number } } = {
  total: 0,
  parts: { decisions: 0, cards: 0, goals: 0 },
}
vi.mock('../lib/api', () => ({
  api: {
    get: vi.fn((path: string) => (
      path.startsWith('/needs-you/count') ? Promise.resolve(mockNeedsYouCount) : Promise.resolve([])
    )),
    post: vi.fn(), patch: vi.fn(), del: vi.fn(),
  },
}))

vi.mock('../components/SessionViewer', () => ({
  SessionViewer: () => null,
}))

vi.mock('../components/ObjectiveModal', () => ({
  ObjectiveModal: () => null,
}))

vi.mock('../components/ObjectiveSearchPanel', () => ({
  ObjectiveSearchPanel: () => null,
}))

vi.mock('./PreviewCard', () => ({
  PreviewCard: ({ objective }: { objective: { id: number } }) => <div data-testid="card" data-id={objective.id} />,
}))

vi.mock('../components/design/primitives', () => ({
  STATUS_META: {
    planning:  { label: 'Plan',      tw: '', tone: '' },
    queue:     { label: 'Queue',     tw: '', tone: '' },
    working:   { label: 'Working',   tw: '', tone: '' },
    ai_review: { label: 'AI Rev',    tw: '', tone: '' },
    review:    { label: 'Needs You', tw: '', tone: '' },
    done:      { label: 'Done',      tw: '', tone: '' },
    cancelled: { label: 'Retired',   tw: '', tone: '' },
  },
  StatusDot: () => null,
  AgentMonogram: () => null,
}))

// Keep the real primitives (Button, IconButton, Input, …); stub only these.
vi.mock('../components/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useConfirm: () => ({ confirm: () => Promise.resolve(true), confirmDialog: null }),
}))

import { PreviewBoard } from './PreviewBoard'

function card(id: number, status: Objective['status'], session_id: string | null = null, extra: Partial<Objective> = {}): Objective {
  return {
    id, title: `card ${id}`, status, session_id, workspace: 'example', parent_id: null,
    routine_id: null, delegate_mode: 0, has_blockers: 0, assigned_usernames: [],
    updated_at: '2026-11-12 14:00:00', created_at: '2026-11-12 14:00:00',
    ...extra,
  } as unknown as Objective
}

describe('PreviewBoard — header need-you count vs Needs You column (obj 900669)', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockNeedsYouCount = { total: 0, parts: { decisions: 0, cards: 0, goals: 0 } }
  })

  const columnCards = (status: string) =>
    Array.from(container.querySelectorAll(`section[data-status="${status}"] [data-testid="card"]`)).map(e => Number(e.getAttribute('data-id')))
  const columnCount = (status: string) =>
    container.querySelector(`[data-testid="column-count-${status}"]`)?.textContent ?? null
  const statusTrigger = () => container.querySelector('[data-testid="board-status"] [data-dropdown-trigger]') as HTMLElement
  const openStatus = async () => {
    flushSync(() => statusTrigger().click())
    await flush()
  }

  // obj 901131: an over-wide card used to make a lane scroll sideways (the
  // list's overflow-y:auto implies overflow-x:auto), so every tile in Needs
  // You drifted left. Every lane list scrolls down only and may shrink.
  it('every column list scrolls vertically only, so no card can drag the lane sideways', async () => {
    mockObjectives = [card(1, 'review'), card(2, 'working', 'cc-2-1'), card(3, 'queue')]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    const lists = Array.from(container.querySelectorAll('[data-testid^="column-list-"]'))
    expect(lists.map(l => l.getAttribute('data-testid'))).toEqual([
      'column-list-planning', 'column-list-working', 'column-list-needs', 'column-list-ready', 'column-list-done',
    ])
    expect(lists.length).toBe(container.querySelectorAll('section[data-status]').length)
    for (const l of lists) {
      expect(l.className).toMatch(/\boverflow-x-hidden\b/)
      expect(l.className).toMatch(/\boverflow-y-auto\b/)
      expect(l.className).toMatch(/\bmin-w-0\b/)
    }
  })

  // obj 902702: board-columns must be a positioned containing block (`relative`)
  // with `min-w-0` and `overscroll-x-contain`, wrapped by an `overflow-x-clip`
  // parent so absolute `sr-only` card labels never escape into <main> and make
  // the app shell horizontally scrollable on iPhone Duo / mobile widths.
  it('board-columns contains absolute descendants and clips sideways overflow (obj 902702)', async () => {
    mockObjectives = [card(1, 'queue'), card(2, 'working', 'cc-2-1')]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    const cols = container.querySelector('[data-testid="board-columns"]') as HTMLElement
    expect(cols).not.toBeNull()
    expect(cols.className).toMatch(/\brelative\b/)
    expect(cols.className).toMatch(/\bmin-w-0\b/)
    expect(cols.className).toMatch(/\boverscroll-x-contain\b/)
    expect(cols.parentElement?.className).toMatch(/\boverflow-x-clip\b/)
    expect(cols.parentElement?.className).toMatch(/\bmin-w-0\b/)
  })

  it('the five Calm lanes, in order, with their names', async () => {
    mockObjectives = [card(1, 'queue')]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    const names = Array.from(container.querySelectorAll('section[data-status] h2')).map(h => h.textContent)
    expect(names).toEqual(['Planning', 'Working', 'Needs you', 'Ready for review', 'Done'])
  })

  it('lane membership is unaffected: agent-occupied review cards sit in Working', async () => {
    // Live board shape on 2026-11-12: 12 cards had status=review, five of them
    // with a worker session running on them.
    mockObjectives = [
      ...[1, 2, 3, 4, 5].map(id => card(id, 'review', `cc-${id}-1794494556883`)),
      card(6, 'review', null, { ai_review_verdict: 'fail' }),
      card(7, 'review', null, { has_blockers: 1 as unknown as boolean }),
      card(8, 'review', null, { job_disposition: 'needs_review' }),
      ...[9, 10, 11].map(id => card(id, 'review')),
      card(12, 'review', null, { ai_review_verdict: 'pass' }),
      card(13, 'working', 'cc-13-1'),
      card(14, 'queue'),
      card(15, 'ai_review'),
    ]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()

    const needsYou = columnCards('needs')
    expect(needsYou.sort((a, b) => a - b)).toEqual([6, 7, 8])
    expect(columnCount('needs')).toBe(String(needsYou.length))

    const ready = columnCards('ready')
    expect(ready.sort((a, b) => a - b)).toEqual([9, 10, 11, 12])
    // obj 904935: "to review" sits in the board status menu now; open it to read the number.
    expect(container.querySelector('[data-testid="board-ready-count"]')).toBeNull()
    await openStatus()
    expect(document.querySelector('[data-testid="board-ready-count"] .font-mono')?.textContent).toBe('4')
    expect(columnCount('ready')).toBe('4')

    expect(columnCards('working').sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 13, 15])
    expect(columnCards('planning')).toEqual([14])
  })

  // obj 904952: the header's total+parts come from GET /api/needs-you/count,
  // not from the lane arrays — it may legitimately differ from what sits in
  // the lanes below it (see the file header comment for why).
  it('header shows the shared Needs-you total and three parts, from the one hook', async () => {
    mockObjectives = [card(6, 'review', null, { ai_review_verdict: 'fail' })]
    mockNeedsYouCount = { total: 6, parts: { decisions: 3, cards: 2, goals: 1 } }
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    expect(container.querySelector('[data-testid="board-needs-you-total"]')?.textContent).toBe('6')
    expect(container.querySelector('[data-testid="board-needs-you-part-decisions"]')?.textContent).toContain('3')
    expect(container.querySelector('[data-testid="board-needs-you-part-cards"]')?.textContent).toContain('2')
    expect(container.querySelector('[data-testid="board-needs-you-part-goals"]')?.textContent).toContain('1')
  })

  it('"Nothing needs you" when the shared total is zero, whatever the lanes hold', async () => {
    mockObjectives = [card(1, 'review', 'cc-1-1'), card(2, 'working', 'cc-2-1')]
    mockNeedsYouCount = { total: 0, parts: { decisions: 0, cards: 0, goals: 0 } }
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    expect(container.querySelector('[data-testid="board-needs-you-empty"]')?.textContent).toBe('Nothing needs you')
    expect(columnCards('needs')).toEqual([])
    expect(columnCards('ready')).toEqual([])
  })
})

/* obj 904935 (design review 2026-12-22): the board's buttons say what they do,
   and the secondary status chips sit behind one menu. */
describe('PreviewBoard — labels and the status menu (obj 904935)', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    document.body.innerHTML = ''
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mockNeedsYouCount = { total: 0, parts: { decisions: 0, cards: 0, goals: 0 } }
    mockObjectives = [
      // Two that wait on a person (Needs you), one finished (Ready for review).
      card(1, 'review', null, { ai_review_verdict: 'fail' }),
      card(2, 'review', null, { has_blockers: 1 as unknown as boolean }),
      card(3, 'review', null, { ai_review_verdict: 'pass' }),
      card(4, 'working', 'cc-4-1'), card(5, 'queue'),
    ]
  })

  const mount = async () => {
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
  }
  const header = () => container.querySelector('[data-testid="board-header"]') as HTMLElement
  /** What a screen reader announces: aria-label, else the element aria-labelledby points at, else its text. */
  const nameOf = (el: Element) => {
    const label = el.getAttribute('aria-label')?.trim()
    if (label) return label
    const by = el.getAttribute('aria-labelledby')
    const named = by ? document.getElementById(by)?.textContent?.trim() : ''
    return named || (el.textContent ?? '').trim()
  }
  const tipFor = (el: Element) => {
    const id = el.getAttribute('aria-describedby') ?? el.getAttribute('aria-labelledby')
    return id ? document.getElementById(id) : null
  }

  it('the New card button shows the words "New card", not a bare plus', async () => {
    await mount()
    const btn = header().querySelector('[data-testid="board-new-card"]') as HTMLElement
    expect(btn.textContent?.trim()).toBe('New card')
    expect(btn.getAttribute('aria-label')).toBe('New card')
    // The icon is decoration: only the words are read out.
    expect(btn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(tipFor(btn)?.getAttribute('role')).toBe('tooltip')
    expect(tipFor(btn)?.textContent).toBe('Create a new card')
  })

  it('each lane Select button is named for its lane and has a tooltip', async () => {
    await mount()
    const selects = Array.from(container.querySelectorAll('[data-testid="triage-toggle"]'))
    expect(selects.map(b => b.getAttribute('aria-label'))).toEqual([
      'Select cards in Needs you',
      'Select cards in Ready for review',
    ])
    for (const b of selects) {
      // The name starts with the word on the button, so voice control ("click Select") still finds it.
      expect(b.textContent?.trim()).toBe('Select')
      expect(b.getAttribute('title')).toBeNull()
      expect(tipFor(b)?.getAttribute('role')).toBe('tooltip')
      expect(tipFor(b)?.textContent).toMatch(/mark done, reassign or dismiss/)
    }
  })

  it('every button and link on the board has an accessible name, and every icon-only one has a tooltip', async () => {
    await mount()
    const controls = Array.from(container.querySelectorAll('button, a[href], [role="button"]'))
    expect(controls.length).toBeGreaterThan(8)
    for (const el of controls) {
      expect(nameOf(el), `no accessible name: ${el.outerHTML.slice(0, 160)}`).not.toBe('')
    }
    // Header actions keep a name when a narrow header hides their words (CSS), plus a tip in place of title=.
    const named = ['Search cards', 'Archive', 'New workflow', 'New card']
    for (const n of named) {
      const btn = header().querySelector(`button[aria-label="${n}"]`)
      expect(btn, n).not.toBeNull()
      expect(btn!.getAttribute('title')).toBeNull()
      expect(tipFor(btn!)?.getAttribute('role'), n).toBe('tooltip')
    }
  })

  it('the header keeps "need you" visible and groups the other status chips behind one menu', async () => {
    // obj 904952: the header's "need you" is the shared total now, not the lane length.
    mockNeedsYouCount = { total: 3, parts: { decisions: 1, cards: 2, goals: 0 } }
    await mount()
    // Needs you stays on the header: the one shared number, with its parts.
    expect(header().querySelector('[data-testid="board-needs-you-total"]')?.textContent).toBe('3')
    expect(header().querySelector('[data-testid="board-needs-you-count"]')).toBeNull()
    // The old loose chips are gone from the header...
    expect(header().querySelector('[data-testid="board-ready-count"]')).toBeNull()
    const trigger = header().querySelector('[data-testid="board-status"] [data-dropdown-trigger]') as HTMLElement
    expect(trigger.getAttribute('aria-label')).toBe('Board status: 5 cards, 1 to review, live updates on')
    expect(trigger.textContent).toContain('5 cards')
    // ...and every one of them is a row of the menu: nothing was removed.
    flushSync(() => trigger.click())
    await flush()
    const panel = document.querySelector('[data-testid="board-status-panel"]') as HTMLElement
    const rows = Array.from(panel.querySelectorAll('dt')).map(dt => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`)
    // The menu's Need you row is the same shared total as the header, never a second number.
    expect(rows).toEqual(['Need you: 3', 'To review: 1', 'Cards shown: 5', 'Live updates: On'])
  })

  it('the status menu opens under its trigger and closes on Escape', async () => {
    await mount()
    const trigger = header().querySelector('[data-testid="board-status"] [data-dropdown-trigger]') as HTMLElement
    flushSync(() => trigger.click())
    await flush()
    const panel = document.querySelector('[data-dropdown-panel]') as HTMLElement
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(panel.getAttribute('data-dropdown-side')).toBe('bottom')
    flushSync(() => { panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })
})
