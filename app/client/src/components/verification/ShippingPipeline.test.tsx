// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { CardVerification } from '../../../../shared/card-verification'
import {
  DELIVERY_REASONS, deliveryReasonText, deliverySummary,
  type DeliveryPipeline, type DeliveryStep, type DeliveryStepState, type LoopDelivery,
} from '../../../../shared/delivery-status'
import { cleanup, click, render } from '../../test/render'

/* Shipping pipeline (L-27 B6, obj 902857): PR merged, Public repo synced, Live
   on server. Every state a step can show, where it is mounted (the verification
   strip, the loop page section), and that a card or loop with no pull request
   shows nothing. */

const apiGet = vi.fn((_url: string): Promise<unknown> => Promise.resolve({}))
vi.mock('../../lib/api', () => ({ api: { get: (url: string) => apiGet(url), post: () => Promise.resolve({ ok: true }) } }))

const { ShippingPipelineView, LoopShippingSection } = await import('./ShippingPipeline')
const { VerificationStripView } = await import('./VerificationStrip')

const step = (key: DeliveryStep['key'], state: DeliveryStepState, over: Partial<DeliveryStep> = {}): DeliveryStep => ({ key, state, at: null, reason: null, ...over })
const pipeline = (steps: DeliveryStep[]): DeliveryPipeline => ({ pr_number: 1193, pr_url: 'https://github.com/acme/app/pull/1193', steps, checked_at: '2026-12-11T10:00:00Z' })
const MERGED = step('merged', 'done', { at: new Date(Date.now() - 2 * 3600_000).toISOString() })

const q = (root: Element, id: string) => root.querySelector(`[data-testid="${id}"]`)
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const stepEl = (root: Element, key: string) => root.querySelector<HTMLElement>(`[data-testid="shipping-step"][data-step="${key}"]`)
const stateOf = (root: Element, key: string) => text(stepEl(root, key)?.querySelector('[data-testid="shipping-step-state"]') ?? null)

beforeEach(() => { apiGet.mockReset() })
afterEach(async () => { await cleanup() })

describe('ShippingPipelineView', () => {
  it('shows the three steps in order with plain words', async () => {
    const { container } = await render(<ShippingPipelineView pipeline={pipeline([MERGED, step('synced', 'in_progress', { reason: 'in_sync_pr' }), step('live', 'not_yet', { reason: 'waiting_for_deploy' })])} />)
    const steps = [...container.querySelectorAll('[data-testid="shipping-step"]')]
    expect(steps.map(s => s.getAttribute('data-step'))).toEqual(['merged', 'synced', 'live'])
    expect(text(stepEl(container, 'merged'))).toMatch(/^PR merged ?Done 2 hours ago$/i)
    expect(stateOf(container, 'synced')).toBe('In progress')
    expect(stateOf(container, 'live')).toBe('Not yet')
    expect(stepEl(container, 'live')?.getAttribute('aria-label')).toBe('Live on server: Not yet')
    // Compact: no reasons until asked for.
    expect(q(container, 'shipping-step-reason')).toBeNull()
  })

  it('a step whose source could not be read says Not known, never Done', async () => {
    const { container } = await render(<ShippingPipelineView detailed pipeline={pipeline([MERGED, step('synced', 'unknown', { reason: 'public_repo_unreadable' }), step('live', 'unknown', { reason: 'history_unreadable' })])} />)
    expect(stateOf(container, 'synced')).toBe('Not known')
    expect(stateOf(container, 'live')).toBe('Not known')
    expect(stepEl(container, 'live')?.getAttribute('data-state')).toBe('unknown')
    expect(text(stepEl(container, 'synced'))).toContain('The public repo could not be read just now.')
    expect(text(stepEl(container, 'live'))).not.toMatch(/Done/)
  })

  it('live: Done with the time when the server knows it, without one when it does not', async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString()
    const a = await render(<ShippingPipelineView pipeline={pipeline([MERGED, step('synced', 'done'), step('live', 'done', { at })])} />)
    expect(text(stepEl(a.container, 'live'))).toMatch(/^Live on server ?Done 5 minutes ago$/i)
    expect(stateOf(a.container, 'synced')).toBe('Done')
    expect(q(a.container, 'shipping-pipeline')?.getAttribute('data-summary')).toBe('Live on server')
  })

  it('an install with no public copy shows two steps', async () => {
    const { container } = await render(<ShippingPipelineView pipeline={pipeline([MERGED, step('live', 'in_progress', { reason: 'deploy_running' })])} detailed />)
    expect(container.querySelectorAll('[data-testid="shipping-step"]').length).toBe(2)
    expect(stepEl(container, 'synced')).toBeNull()
    expect(text(stepEl(container, 'live'))).toContain('A deploy is running now.')
  })

  it('every reason has plain words with no dash used as punctuation', () => {
    for (const r of DELIVERY_REASONS) {
      const words = deliveryReasonText(r)
      expect(words, r).toBeTruthy()
      expect(words).not.toMatch(/ - |—|–/)
    }
  })

  it('the one-line summary never says live unless the live step is done', () => {
    const cases: Array<[DeliveryStep[], string]> = [
      [[step('merged', 'not_yet'), step('synced', 'not_yet'), step('live', 'not_yet')], 'Not merged yet'],
      [[step('merged', 'unknown'), step('synced', 'unknown'), step('live', 'unknown')], 'Merge not known'],
      [[MERGED, step('synced', 'not_yet'), step('live', 'not_yet')], 'Merged, not live yet'],
      [[MERGED, step('synced', 'done'), step('live', 'not_yet')], 'Merged and synced, not live yet'],
      [[MERGED, step('synced', 'done'), step('live', 'in_progress')], 'Merged, deploy running'],
      [[MERGED, step('synced', 'done'), step('live', 'unknown')], 'Merged, live state not known'],
      [[MERGED, step('synced', 'not_yet'), step('live', 'done')], 'Live on server'],
    ]
    for (const [steps, want] of cases) expect(deliverySummary(pipeline(steps))).toBe(want)
  })
})

describe('inside the verification strip', () => {
  const data = (delivery: DeliveryPipeline | null | undefined): CardVerification => ({
    objective_id: 902857,
    status: 'done',
    prs: delivery === undefined ? [] : [{ number: 1193, url: 'https://github.com/acme/app/pull/1193', repo: 'acme/app', title: 'B5', state: 'merged', checks: { state: 'passed', failed: [], pending: [], merge_state: null, checked_at: new Date().toISOString() } }],
    review: { verdict: 'pass', findings: null, findings_truncated: false, pending: false, iteration: 1, head_sha: null },
    artifact: { exists: false, preview: null, truncated: false, size: null, modified_at: null },
    ...(delivery === undefined ? {} : { delivery }),
  })

  it('shows the pipeline under the chips without opening the details; the reasons come with the details', async () => {
    const d = data(pipeline([MERGED, step('synced', 'not_yet', { reason: 'not_in_public_repo' }), step('live', 'not_yet', { reason: 'waiting_for_deploy' })]))
    const { container } = await render(<VerificationStripView data={d} />)
    expect(q(container, 'verification-details')).toBeNull()
    expect(q(container, 'verification-shipping')).not.toBeNull()
    expect(stateOf(container, 'live')).toBe('Not yet')
    expect(q(container, 'shipping-step-reason')).toBeNull()
    await click(q(container, 'verification-toggle'))
    expect(text(stepEl(container, 'live'))).toContain('Merged, and waiting for a deploy.')
  })

  it('no pipeline on a card with no pull request, a card on another repo, or an older server', async () => {
    for (const d of [data(undefined), data(null), { ...data(null), delivery: { steps: [] } as unknown as DeliveryPipeline }]) {
      const { container } = await render(<VerificationStripView data={d} />)
      expect(q(container, 'verification-shipping')).toBeNull()
      expect(q(container, 'shipping-pipeline')).toBeNull()
      await cleanup()
    }
  })
})

describe('LoopShippingSection', () => {
  const loop = (cards: LoopDelivery['cards'], more = 0): LoopDelivery => ({ loop_id: 27, cards, more })
  const section = () => render(<MemoryRouter><LoopShippingSection loopId={27} /></MemoryRouter>)

  it('lists each merged card with its steps and counts what is live', async () => {
    apiGet.mockResolvedValue(loop([
      { id: 902855, title: 'B5 autonomy ladder', delivery: pipeline([MERGED, step('synced', 'done'), step('live', 'done')]) },
      { id: 902853, title: 'B4 agent builder', delivery: pipeline([MERGED, step('synced', 'in_progress', { reason: 'in_sync_pr_blocked' }), step('live', 'not_yet', { reason: 'waiting_for_deploy' })]) },
    ], 3))
    const { container } = await section()
    expect(apiGet).toHaveBeenCalledWith('/loops/27/delivery')
    expect(text(q(container, 'loop-shipping-count'))).toBe('1 of 2 merged changes are live on the server')
    const rows = [...container.querySelectorAll('[data-testid="loop-shipping-card"]')]
    expect(rows.map(r => r.getAttribute('data-card-id'))).toEqual(['902855', '902853'])
    expect(text(rows[1])).toContain('blocked by a check or a review')
    expect(rows[0].querySelector('a[href="/o/902855"]')).not.toBeNull()
    expect(text(q(container, 'loop-shipping-more'))).toBe('3 more merged cards are not shown here. Open a card to see its steps.')
  })

  it('Check again asks the sources again', async () => {
    apiGet.mockResolvedValue(loop([{ id: 1, title: 'One', delivery: pipeline([MERGED, step('live', 'not_yet')]) }]))
    const { container } = await section()
    await click(q(container, 'loop-shipping-refresh'))
    expect(apiGet).toHaveBeenLastCalledWith('/loops/27/delivery?refresh=1')
    // The touch target is at least 44px tall on a phone.
    expect(q(container, 'loop-shipping-refresh')?.className).toContain('min-h-11')
  })

  it('shows nothing for a loop with no merged pull request, and on an older server', async () => {
    apiGet.mockResolvedValue(loop([]))
    const a = await section()
    expect(a.container.textContent).toBe('')
    await cleanup()
    apiGet.mockResolvedValue({ error: 'not found' })
    const b = await section()
    expect(b.container.textContent).toBe('')
  })

  it('says so when the status could not be loaded, and never shows a step', async () => {
    apiGet.mockRejectedValue(new Error('offline'))
    const { container } = await section()
    expect(text(q(container, 'loop-shipping-error'))).toContain('The shipping status could not be loaded.')
    expect(q(container, 'shipping-step')).toBeNull()
  })
})
