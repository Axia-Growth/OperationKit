// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'
import { cleanup, click, render } from '../test/render'

/* The card page's top row (obj 904935): Back + "Workspace > Board > Goal > Card". */

const loop = vi.hoisted(() => ({ value: null as null | { id: number; title: string } }))
vi.mock('../components/loop-page/cardLoops', () => ({ useCardLoop: () => loop.value }))
vi.mock('../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({ labelOf: (s: string) => (s === 'your-org' ? 'Example Growth' : s) }),
}))

import { CardBreadcrumb, hasInAppHistory } from './CardBreadcrumb'

const CARD = { id: 902184, title: 'Pricing page refresh', workspace: 'your-org', status: 'working' } as unknown as Objective

const onNavigate = vi.fn()
const onBack = vi.fn()
const mount = (objective: Objective | null = CARD) =>
  render(<CardBreadcrumb objectiveId={902184} objective={objective} onNavigate={onNavigate} onBack={onBack} />)
const crumb = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement
const trail = () => Array.from(document.querySelectorAll('nav[aria-label="Breadcrumb"] li')).map(li => li.textContent)
const back = () => document.querySelector('[data-testid="card-back"]') as HTMLAnchorElement

beforeEach(() => { loop.value = null; onNavigate.mockClear(); onBack.mockClear(); window.history.replaceState(null, '', '/o/902184') })
afterEach(cleanup)

describe('CardBreadcrumb', () => {
  it('shows workspace > Board > card, each earlier step a working link', async () => {
    await mount()
    expect(trail()).toEqual(['Example Growth', 'Board', 'Pricing page refresh'])
    expect(crumb('crumb-workspace').querySelector('a')?.getAttribute('href')).toBe('/w/your-org')
    expect(crumb('crumb-board').querySelector('a')?.getAttribute('href')).toBe('/board')
    expect(crumb('crumb-card').querySelector('[aria-current="page"]')?.textContent).toBe('Pricing page refresh')
    expect(crumb('crumb-goal')).toBeNull()
    await click(crumb('crumb-workspace').querySelector('a'))
    expect(onNavigate).toHaveBeenLastCalledWith('/w/your-org')
    await click(crumb('crumb-board').querySelector('a'))
    expect(onNavigate).toHaveBeenLastCalledWith('/board')
  })

  it('adds the goal, linked to its page, when the card belongs to one', async () => {
    loop.value = { id: 13, title: 'Pricing page refresh' }
    await mount()
    expect(trail()).toEqual(['Example Growth', 'Board', 'L-13 Pricing page refresh', 'Pricing page refresh'])
    const goal = crumb('crumb-goal').querySelector('a') as HTMLAnchorElement
    expect(goal.getAttribute('href')).toBe('/loops/13')
    expect(goal.getAttribute('title')).toBe('Goal L-13: Pricing page refresh. Open the goal.')
    await click(goal)
    expect(onNavigate).toHaveBeenLastCalledWith('/loops/13')
  })

  it('while the card is still loading the trail ends at "Card #id"', async () => {
    await mount(null)
    expect(trail()).toEqual(['Board', 'Card #902184'])
  })

  it('Back is a real link to the Board with visible text', async () => {
    await mount()
    expect(back().getAttribute('href')).toBe('/board')
    expect(back().textContent?.trim()).toBe('Back')
  })

  it('Back on a direct link (nothing earlier in this tab) goes to the Board', async () => {
    window.history.replaceState({ idx: 0 }, '', '/o/902184')
    expect(hasInAppHistory()).toBe(false)
    await mount()
    await click(back())
    expect(onBack).not.toHaveBeenCalled()
    expect(onNavigate).toHaveBeenCalledWith('/board')
  })

  it('Back after arriving from another page returns there (one step back), not to the Board', async () => {
    window.history.replaceState({ idx: 3 }, '', '/o/902184')
    expect(hasInAppHistory()).toBe(true)
    await mount()
    await click(back())
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onNavigate).not.toHaveBeenCalled()
  })
})
