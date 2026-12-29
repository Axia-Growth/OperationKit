// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'
import { BriefPanel, closedOverReviewLine } from './BriefPanel'
import { cleanup, render } from '../../test/render'

/* obj 900959 — the card says "not reviewed" when the reviewer session failed
   (no verdict badge), and shows one plain line when it was closed over a
   non-pass review. */

vi.mock('./SpendPanel', () => ({ SpendPanel: () => null }))

afterEach(async () => { await cleanup() })

const card = (over: Partial<Objective>): Objective =>
  ({ id: 7, title: 'A card', status: 'done', ai_review_verdict: null, ai_review_findings: null, ...over }) as Objective

const q = (c: HTMLElement, id: string) => c.querySelector(`[data-testid="${id}"]`)

describe('closedOverReviewLine', () => {
  it('names who and why', () => {
    expect(closedOverReviewLine({ verdict: 'fail', by: 'bot:Operation Kit Dev', reason: 'verified by hand', at: 'x' }))
      .toBe('Closed without a passing review by Operation Kit Dev: verified by hand')
  })
  it('names who only when no reason was given', () => {
    expect(closedOverReviewLine({ verdict: 'blocked', by: 'user', reason: null, at: 'x' }))
      .toBe('Closed without a passing review by a person.')
    expect(closedOverReviewLine({ verdict: 'blocked', by: 'state-poller', reason: '  ', at: 'x' }))
      .toBe('Closed without a passing review by the system.')
  })
})

describe('BriefPanel review hygiene', () => {
  it('shows the closed-over-review line when the card carries it', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({ ai_review_verdict: 'fail', closed_over_review: { verdict: 'fail', by: 'user', reason: 'shipping anyway', at: '2026-11-16 10:00:00' } })}
        reviews={[]}
        prs={[]}
      />,
    )
    expect(q(container, 'closed-over-review')?.textContent).toBe('Closed without a passing review by a person: shipping anyway')
  })

  it('shows neither line on an ordinary card', async () => {
    const { container } = await render(<BriefPanel objective={card({ ai_review_verdict: 'pass', closed_over_review: null, review_runner_failure: null })} reviews={[]} prs={[]} />)
    expect(q(container, 'closed-over-review')).toBeNull()
    expect(q(container, 'review-not-run')).toBeNull()
  })
})

// obj 904725 (loop L-47) — a structured merge hold shows a plain line on the card.
describe('BriefPanel merge hold', () => {
  it('shows the held line when the card carries a merge hold', async () => {
    const { container } = await render(<BriefPanel objective={card({ merge_hold: true })} reviews={[]} prs={[]} />)
    expect(q(container, 'merge-hold-banner')?.textContent).toContain('Held: PR only. Not merged until the owner lifts the hold.')
  })

  it('shows no held line on an ordinary card', async () => {
    const { container } = await render(<BriefPanel objective={card({ merge_hold: false })} reviews={[]} prs={[]} />)
    expect(q(container, 'merge-hold-banner')).toBeNull()
  })

  // obj 901966 (public issue #163) — the reviewer model, with a "same model
  // as the worker" note when it matches the worker model.
  it('shows the reviewer model and a same-model note when it matches the worker model', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({
          ai_review_verdict: 'pass',
          ai_review_findings: 'Looks good.',
          ai_review_reviewer_model: 'claude-sonnet-5',
          ai_review_worker_model: 'claude-sonnet-5',
        })}
        reviews={[]}
        prs={[]}
      />,
    )
    const line = q(container, 'ai-review-model-line')
    expect(line?.textContent).toContain('claude-sonnet-5')
    expect(line?.textContent).toContain('same model that ran the card')
  })

  it('shows the reviewer model with no same-model note when it differs from the worker model', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({
          ai_review_verdict: 'pass',
          ai_review_findings: 'Looks good.',
          ai_review_reviewer_model: 'claude-opus-5-5',
          ai_review_worker_model: 'claude-sonnet-5',
        })}
        reviews={[]}
        prs={[]}
      />,
    )
    const line = q(container, 'ai-review-model-line')
    expect(line?.textContent).toContain('claude-opus-5-5')
    expect(line?.textContent).not.toContain('same model that ran the card')
  })

  it('shows no model line when the review predates the column', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({ ai_review_verdict: 'pass', ai_review_findings: 'Looks good.', ai_review_reviewer_model: null, ai_review_worker_model: null })}
        reviews={[]}
        prs={[]}
      />,
    )
    expect(q(container, 'ai-review-model-line')).toBeNull()
  })

  it('shows "Not reviewed" with the runner failure and no verdict badge when the reviewer session failed', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({ status: 'review', review_runner_failure: { cause: 'no_output', reason: 'The reviewer session produced no output.', at: '2026-11-16 10:00:00' } })}
        reviews={[]}
        prs={[]}
      />,
    )
    const block = q(container, 'review-not-run')
    expect(block?.textContent).toContain('Not reviewed')
    expect(block?.textContent).toContain('The reviewer session produced no output.')
    expect(container.textContent).not.toMatch(/blocked/i)
  })
})

/* obj 901496 — "done" and the stop conditions are their own sections on the card. */
describe('BriefPanel card brief', () => {
  it('shows Done when and Stop and report if as sections, and takes the stop list out of the description', async () => {
    const { container } = await render(
      <BriefPanel
        objective={card({
          status: 'working',
          completion_goal: 'One open PR, CI green.',
          description: 'Add the export button.\n\n## Stop and report if\n- it needs a database migration\n- the button already exists\n\n— Requested in chat with "Dev" by sam.',
        })}
        reviews={[]}
        prs={[]}
      />,
    )
    expect(q(container, 'brief-done-when')?.textContent).toContain('One open PR, CI green.')
    const stops = [...(q(container, 'brief-stop-conditions')?.querySelectorAll('li') ?? [])].map(li => li.textContent)
    expect(stops).toEqual(['it needs a database migration', 'the button already exists'])
    const text = container.textContent ?? ''
    expect(text).toContain('Add the export button.')
    expect(text).toContain('Requested in chat')
    expect(text.match(/it needs a database migration/g)).toHaveLength(1)
  })

  it('shows neither section on a card filed without them', async () => {
    const { container } = await render(<BriefPanel objective={card({ description: 'Just do it.', completion_goal: null })} reviews={[]} prs={[]} />)
    expect(q(container, 'brief-done-when')).toBeNull()
    expect(q(container, 'brief-stop-conditions')).toBeNull()
    expect(container.textContent).toContain('Just do it.')
  })
})
