// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, render } from '../../test/render'
import type { LoopCardView } from './loopView'

/* obj 902850 (L-27 B3): on the loop page a card that only waits on the system
   shows the plain waiting state and its reason, never "Review". */

vi.mock('../../lib/api', () => ({ api: { get: () => Promise.resolve({}), post: () => Promise.resolve({}) }, ApiError: class extends Error {} }))

const { LoopCardsSection } = await import('./LoopCardsSection')

const card = (over: Partial<LoopCardView>): LoopCardView => ({
  id: 902850, title: 'Truthful runtime states', status: 'working', group: 'working', needs_you: [], parent_id: null,
  pr_url: null, pr_number: null, prs: [], final_summary: null, inherited_from: null, linked_by: null, linked_at: null, updated_at: null,
  ...over,
})

afterEach(cleanup)

describe('LoopCardsSection waiting state', () => {
  it('shows Waiting for seat with its reason in the Working group', async () => {
    const reason = 'Every Codex account is busy or at its limit. This card starts again on its own when one is free.'
    const { container } = await render(
      <MemoryRouter>
        <LoopCardsSection
          loopId={27}
          hiddenCards={0}
          canEdit={false}
          onChanged={() => {}}
          cards={[
            // Stored status `review` (an older path parked it there): the server grouped it under Working.
            card({ id: 1, status: 'review', group: 'working', runtime_wait: { state: 'waiting_for_seat', reason } }),
            card({ id: 2, status: 'working', group: 'working', runtime_wait: null }),
            card({ id: 3, status: 'review', group: 'needs_you', needs_you: ['blocker'], runtime_wait: { state: 'waiting_for_seat', reason } }),
          ]}
        />
      </MemoryRouter>,
    )
    const row = (id: number) => container.querySelector<HTMLElement>(`[data-testid="loop-card"][data-card-id="${id}"]`)!
    const waiting = row(1)
    expect(waiting.closest('[data-testid="loop-card-group"]')?.getAttribute('data-group')).toBe('working')
    expect(waiting.querySelector('[data-testid="loop-card-wait"]')?.textContent).toBe('Waiting for seat')
    expect(waiting.querySelector('[data-testid="loop-card-wait"]')?.getAttribute('data-wait')).toBe('waiting_for_seat')
    expect(waiting.querySelector('[data-testid="loop-card-wait-reason"]')?.textContent).toBe(reason)
    expect(waiting.querySelector('[data-testid="loop-card-status"]')).toBeNull()
    expect(waiting.textContent).not.toMatch(/Review/)
    // A card that is not waiting keeps its status chip.
    expect(row(2).querySelector('[data-testid="loop-card-wait"]')).toBeNull()
    expect(row(2).querySelector('[data-testid="loop-card-status"]')).not.toBeNull()
    // A card that needs the person shows that, not the wait.
    expect(row(3).querySelector('[data-testid="loop-card-wait"]')).toBeNull()
  })
})
