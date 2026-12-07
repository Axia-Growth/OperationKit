// @vitest-environment jsdom
/**
 * obj 902312 — the Calm board lanes, board card chips and card drawer, on the
 * live board component (mocks shared with PreviewBoard.triage.test.tsx).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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

let mockMobile = false
vi.mock('../hooks/useMediaQuery', () => ({
  useIsBoardMobile: () => mockMobile,
}))


vi.mock('../components/SessionViewer', () => ({
  SessionViewer: ({ objective }: { objective: { id: number } }) => <div data-testid="session-viewer" data-id={objective.id} />,
}))

vi.mock('../components/ObjectiveModal', () => ({
  ObjectiveModal: () => null,
}))

vi.mock('../components/ObjectiveSearchPanel', () => ({
  ObjectiveSearchPanel: () => null,
}))



const apiPost = vi.fn()
const apiGet = vi.fn((path: string) => {
  if (path.startsWith('/board-triage/owners')) {
    return Promise.resolve({ humans: [{ id: 1, username: 'operator' }, { id: 2, username: 'casey' }], bots: [{ id: 'operation-kit', name: 'Operation Kit' }] })
  }
  if (path.startsWith('/board-triage/batches')) return Promise.resolve({ batches: [] })
  return Promise.resolve([])
})
vi.mock('../lib/api', () => ({
  api: { get: (p: string) => apiGet(p), post: (...a: unknown[]) => apiPost(...a), patch: vi.fn(), del: vi.fn() },
}))

import { PreviewBoard } from './PreviewBoard'

/* obj 902312 — the Calm board (Figma 36:2923 / 36:3175 / 38:395): a card's
   title opens the card drawer; "Open full card" in it opens the full viewer
   (chat, terminal, review controls) the click used to open; a phone shows one
   lane at a time under a tab row, the lanes that wait on a person first. */

function card(id: number, status: Objective['status'], extra: Partial<Objective> = {}): Objective {
  return {
    id, title: `card ${id}`, status, session_id: null, workspace: 'example', parent_id: null,
    routine_id: null, delegate_mode: 0, has_blockers: 0, assigned_usernames: [],
    updated_at: '2026-11-12 14:00:00', created_at: '2026-11-12 14:00:00',
    ...extra,
  } as unknown as Objective
}

describe('PreviewBoard — Calm lanes and card drawer (obj 902312)', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    mockMobile = false
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    root.unmount()
    container.remove()
    document.body.innerHTML = ''
  })

  const click = async (el: Element | null) => {
    expect(el).toBeTruthy()
    flushSync(() => (el as HTMLElement).click())
    await flush()
  }

  it('a card title opens the drawer; "Open full card" opens the full viewer', async () => {
    mockObjectives = [card(1, 'review', { assigned_usernames: ['operator'] }), card(2, 'working', { session_id: 'cc-2-1' })]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    expect(document.querySelector('[data-testid="card-drawer"]')).toBeNull()
    await click(container.querySelector('[data-testid="board-card"][data-id="1"] [data-testid="card-title"]'))
    const drawer = document.querySelector('[data-testid="card-drawer"]')
    expect(drawer?.querySelector('h2')?.textContent).toBe('card 1')
    expect(container.querySelector('[data-testid="board-card"][data-id="1"]')?.getAttribute('data-active')).toBe('1')
    expect(document.querySelector('[data-testid="session-viewer"]')).toBeNull()
    await click(document.querySelector('[data-testid="drawer-open-full"]'))
    expect(document.querySelector('[data-testid="session-viewer"]')?.getAttribute('data-id')).toBe('1')
  })

  it('every card shows its lane chip: Needs you orange, Ready for review violet', async () => {
    mockObjectives = [
      card(1, 'review', { assigned_usernames: ['operator'], ai_review_verdict: 'fail' }),
      card(2, 'review', { assigned_usernames: ['operator'], ai_review_verdict: 'pass' }),
      card(3, 'queue', { assigned_usernames: ['operator'] }),
    ]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    const chip = (id: number) => container.querySelector(`[data-testid="board-card"][data-id="${id}"] [data-tone]`)
    expect(chip(1)?.getAttribute('data-tone')).toBe('needs')
    expect(chip(1)?.textContent).toBe('Needs you')
    expect(chip(2)?.getAttribute('data-tone')).toBe('review')
    // obj 902553: on the card the violet pill reads "Review" so the one-line meta row fits a narrow lane.
    expect(chip(2)?.textContent).toBe('Review')
    expect(chip(3)?.textContent).toBe('Queued')
    expect(container.querySelector('section[data-status="needs"] [data-testid="board-card"][data-id="1"]')).toBeTruthy()
    expect(container.querySelector('section[data-status="ready"] [data-testid="board-card"][data-id="2"]')).toBeTruthy()
  })

  it('a phone shows one lane under tabs in the design order, opening on Needs you when it has cards', async () => {
    mockMobile = true
    mockObjectives = [
      card(1, 'review', { assigned_usernames: ['operator'], has_blockers: 1 as unknown as boolean }),
      card(2, 'queue', { assigned_usernames: ['operator'] }),
    ]
    flushSync(() => root.render(<PreviewBoard workspaces={['example' as Workspace]} />))
    await flush()
    const tabs = Array.from(container.querySelectorAll('[role="tab"]')).map(t => t.textContent)
    expect(tabs.map(t => t?.replace(/\d+$/, ''))).toEqual(['Plan', 'Working', 'Needs you', 'Review', 'Done'])
    expect(Array.from(container.querySelectorAll('section[data-status]')).map(s => s.getAttribute('data-status'))).toEqual(['needs'])
    await click(Array.from(container.querySelectorAll('[role="tab"]')).find(t => t.textContent?.startsWith('Plan')) ?? null)
    expect(Array.from(container.querySelectorAll('section[data-status]')).map(s => s.getAttribute('data-status'))).toEqual(['planning'])
    expect(container.querySelector('[data-testid="board-card"][data-id="2"]')).toBeTruthy()
  })
})
