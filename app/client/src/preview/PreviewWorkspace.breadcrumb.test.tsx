// @vitest-environment jsdom
/**
 * obj 904935: the card page (/o/<id>) shows a Back link and the trail
 * "Workspace > Board > Goal > Card", and its links really navigate — on a
 * direct link too. Runs the real page inside a real router.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

const CARD = { id: 902184, title: 'Pricing page refresh', workspace: 'your-org', status: 'working', parent_id: null } as unknown as Objective
const loop = vi.hoisted(() => ({ value: null as null | { id: number; title: string } }))

vi.mock('../components/loop-page/cardLoops', () => ({ useCardLoop: () => loop.value }))
vi.mock('../hooks/useWorkspaces', () => ({ useWorkspaces: () => ({ labelOf: (s: string) => (s === 'your-org' ? 'Example Growth' : s) }) }))
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] } }) }))
vi.mock('../hooks/useObjectives', () => ({
  useObjectives: () => ({ objectives: [], changeStatus: vi.fn(), createObjective: vi.fn(), updateObjective: vi.fn(), deleteObjective: vi.fn() }),
}))
vi.mock('../lib/api', () => ({
  api: {
    get: vi.fn((path: string) => {
      if (path === '/objectives/902184') return Promise.resolve(CARD)
      // Card 55 never answers: it stands for a card that is still loading.
      if (path === '/objectives/55') return new Promise(() => {})
      if (path.endsWith('/uploads')) return Promise.resolve({ files: [] })
      return Promise.resolve([])
    }),
  },
}))
vi.mock('../components/SessionViewer', () => ({ SessionViewer: ({ objective }: { objective: Objective }) => <div data-testid="viewer">{objective.title}</div> }))
vi.mock('../components/ObjectiveModal', () => ({ ObjectiveModal: () => null }))
vi.mock('./FileRail', () => ({ FileRail: () => null }))
vi.mock('./FilePreviewModal', () => ({ FilePreviewModal: () => null }))
vi.mock('./SubObjectiveRail', () => ({ SubObjectiveRail: () => null, SubCardsDisclosure: () => null }))
vi.mock('./SubCardPopup', () => ({ SubCardPopup: () => null }))

import { PreviewWorkspace } from './PreviewWorkspace'

function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname}</div>
}
const where = () => document.querySelector('[data-testid="where"]')?.textContent
const mount = (entries: string[]) => render(
  <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
    <Where />
    <Routes>
      <Route path="/o/:id" element={<PreviewWorkspace workspaces={[]} />} />
      <Route path="*" element={<div data-testid="other-page" />} />
    </Routes>
  </MemoryRouter>,
)
const loaded = () => vi.waitFor(() => expect(document.querySelector('[data-testid="viewer"]')).not.toBeNull())
const trail = () => Array.from(document.querySelectorAll('nav[aria-label="Breadcrumb"] li')).map(li => li.textContent)
const link = (testId: string) => document.querySelector(`[data-testid="${testId}"] a`) as HTMLAnchorElement

beforeEach(() => { loop.value = null; window.history.replaceState(null, '', '/') })
afterEach(cleanup)

describe('card page breadcrumb (obj 904935)', () => {
  it('a direct link renders Back and workspace > Board > card above the card', async () => {
    await mount(['/o/902184'])
    await loaded()
    expect(trail()).toEqual(['Example Growth', 'Board', 'Pricing page refresh'])
    const row = document.querySelector('[data-testid="card-breadcrumb"]') as HTMLElement
    const viewer = document.querySelector('[data-testid="viewer"]') as HTMLElement
    expect(row.compareDocumentPosition(viewer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the goal, linked, when the card belongs to one', async () => {
    loop.value = { id: 13, title: 'Pricing page refresh' }
    await mount(['/o/902184'])
    await loaded()
    expect(trail()).toEqual(['Example Growth', 'Board', 'L-13 Pricing page refresh', 'Pricing page refresh'])
    await click(link('crumb-goal'))
    expect(where()).toBe('/loops/13')
  })

  it('the Board and workspace links navigate inside the app', async () => {
    await mount(['/o/902184'])
    await loaded()
    await click(link('crumb-board'))
    expect(where()).toBe('/board')
    await cleanup()
    await mount(['/o/902184'])
    await loaded()
    await click(link('crumb-workspace'))
    expect(where()).toBe('/w/your-org')
  })

  it('Back on a direct link falls back to the Board', async () => {
    window.history.replaceState({ idx: 0 }, '', '/')
    await mount(['/o/902184'])
    await loaded()
    await click(document.querySelector('[data-testid="card-back"]'))
    expect(where()).toBe('/board')
  })

  it('Back returns to the page the person came from', async () => {
    window.history.replaceState({ idx: 1 }, '', '/')
    await mount(['/needs-you', '/o/902184'])
    await loaded()
    await click(document.querySelector('[data-testid="card-back"]'))
    await vi.waitFor(() => expect(where()).toBe('/needs-you'))
  })

  it('the trail is there while the card is still loading', async () => {
    await mount(['/o/55'])
    expect(trail()).toEqual(['Board', 'Card #55'])
  })
})
