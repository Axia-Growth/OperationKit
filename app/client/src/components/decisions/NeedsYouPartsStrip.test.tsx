// @vitest-environment jsdom
/**
 * obj 904952 — the shared Needs-you strip + its filtered list, covered once
 * here instead of once per screen. Proves: the strip shows the total and
 * each part in plain words from the one shared source, and a part's list
 * always has exactly as many rows as its number (acceptance c2, c3).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { NeedsYouPart, NeedsYouRow } from '@operationkit/shared'
import { render, click, cleanup } from '../../test/render'
import { NeedsYouPartsStrip } from './NeedsYouPartsStrip'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock }))

async function flush() {
  for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0))
}

const row = (part: NeedsYouPart, id: number): NeedsYouRow => ({
  key: `${part}-${id}`, part, kind: part === 'decisions' ? 'decision' : part === 'cards' ? 'card' : 'goal',
  id, title: `Item ${id}`, workspace: 'ops', bot: null, objective_id: part === 'cards' ? id : null,
  loop_id: part === 'goals' ? id : null, note: 'Ready for review',
})

beforeEach(() => { apiMock.get.mockReset() })
afterEach(cleanup)

describe('NeedsYouPartsStrip (obj 904952)', () => {
  it('shows the total and each part in plain words', async () => {
    const { container } = await render(
      <NeedsYouPartsStrip total={6} parts={{ decisions: 3, cards: 2, goals: 1 }} testIdPrefix="t" />,
    )
    expect(container.querySelector('[data-testid="t-total"]')?.textContent).toBe('6')
    expect(container.querySelector('[data-testid="t-part-decisions"]')?.textContent).toContain('3')
    expect(container.querySelector('[data-testid="t-part-decisions"]')?.textContent).toContain('decisions')
    expect(container.querySelector('[data-testid="t-part-cards"]')?.textContent).toContain('2')
    expect(container.querySelector('[data-testid="t-part-goals"]')?.textContent).toContain('1')
  })

  it('"Nothing needs you" when the total is zero', async () => {
    const { container } = await render(
      <NeedsYouPartsStrip total={0} parts={{ decisions: 0, cards: 0, goals: 0 }} testIdPrefix="t" />,
    )
    expect(container.querySelector('[data-testid="t-empty"]')?.textContent).toBe('Nothing needs you')
  })

  it('clicking a part opens its list, with exactly as many rows as the shown number', async () => {
    apiMock.get.mockImplementation((path: string) => {
      if (path.startsWith('/needs-you/count') && path.includes('part=cards')) {
        return Promise.resolve({
          total: 6, parts: { decisions: 3, cards: 2, goals: 1 },
          rows: [row('cards', 101), row('cards', 102)],
        })
      }
      return Promise.resolve({ total: 6, parts: { decisions: 3, cards: 2, goals: 1 } })
    })
    const { container } = await render(
      <MemoryRouter><NeedsYouPartsStrip total={6} parts={{ decisions: 3, cards: 2, goals: 1 }} testIdPrefix="t" /></MemoryRouter>,
    )
    await click(container.querySelector('[data-testid="t-part-cards"]')!)
    await flush()
    const list = document.querySelector('[data-testid="needs-you-part-list-cards"]')
    expect(list).not.toBeNull()
    expect(list!.querySelectorAll('li')).toHaveLength(2) // == parts.cards shown above
    expect(apiMock.get).toHaveBeenCalledWith(expect.stringContaining('part=cards'))
  })

  it('an empty part shows "Nothing here right now"', async () => {
    apiMock.get.mockImplementation((path: string) => Promise.resolve(
      path.includes('part=goals')
        ? { total: 5, parts: { decisions: 3, cards: 2, goals: 0 }, rows: [] }
        : { total: 5, parts: { decisions: 3, cards: 2, goals: 0 } },
    ))
    const { container } = await render(
      <MemoryRouter><NeedsYouPartsStrip total={5} parts={{ decisions: 3, cards: 2, goals: 0 }} testIdPrefix="t" /></MemoryRouter>,
    )
    // goals shows 0, but the part is still a clickable button (consistent UI).
    await click(container.querySelector('[data-testid="t-part-goals"]')!)
    await flush()
    expect(document.body.textContent).toContain('Nothing here right now')
  })
})
