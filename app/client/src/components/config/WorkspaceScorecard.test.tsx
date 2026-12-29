// @vitest-environment jsdom
/**
 * obj 904923 — the workspace scorecard: three numbers for the last 7 days with
 * an up or down arrow against the 7 days before, "No data yet" for a metric
 * with no data, and no arrow when the earlier week is empty.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, render } from '../../test/render'
import type { ScorecardMetric, WorkspaceScorecard as Scorecard } from '../../../../shared/workspace-scorecard'
import { formatScorecardDuration, formatScorecardRate, scorecardDirection } from '../../../../shared/workspace-scorecard'

const responses: Record<string, unknown> = {}
const get = vi.fn((p: string) => (p in responses ? Promise.resolve(responses[p]) : Promise.reject(new Error('not found'))))
vi.mock('../../lib/api', () => ({ api: { get: (p: string) => get(p) } }))

const { WorkspaceScorecard } = await import('./WorkspaceScorecard')

const metric = (current: number | null, previous: number | null, count = 4): ScorecardMetric => ({
  current, previous, current_count: current === null ? 0 : count, previous_count: previous === null ? 0 : count,
  direction: scorecardDirection(current, previous),
})
const EMPTY = metric(null, null)
function scorecard(workspace: string, m: Partial<Pick<Scorecard, 'rollback_rate' | 'request_to_done_ms' | 'step_in_rate'>>): Scorecard {
  return {
    workspace, window_days: 7, now: '2026-12-22T12:00:00.000Z', current_start: '2026-12-15T12:00:00.000Z', previous_start: '2026-12-08T12:00:00.000Z',
    rollback_rate: EMPTY, request_to_done_ms: EMPTY, step_in_rate: EMPTY, ...m,
  }
}

afterEach(async () => { await cleanup(); get.mockClear(); for (const k of Object.keys(responses)) delete responses[k] })

/** The tile for one number, and its arrow direction (null = no arrow shown). */
function tile(container: HTMLElement, id: string) {
  const el = container.querySelector(`[data-testid="scorecard-${id}"]`)
  if (!el) throw new Error(`no tile ${id}`)
  const arrow = el.querySelector(`[data-testid="scorecard-${id}-arrow"]`)
  return { text: el.textContent ?? '', arrow: arrow ? arrow.getAttribute('data-direction') : null }
}

describe('WorkspaceScorecard', () => {
  it('shows the three numbers with an up or down arrow against the 7 days before', async () => {
    responses['/admin/workspaces/acme/scorecard'] = scorecard('acme', {
      rollback_rate: metric(0.5, 0.25),
      request_to_done_ms: metric(4 * 3_600_000, 7 * 3_600_000, 3),
      step_in_rate: metric(0.2, 0.2),
    })
    const { container } = await render(<WorkspaceScorecard slug="acme" />)
    const rollback = tile(container, 'rollback-rate')
    expect(rollback.text).toContain('50%')
    expect(rollback.arrow).toBe('up')
    expect(rollback.text).toContain('was 25% the 7 days before')

    const done = tile(container, 'request-to-done')
    expect(done.text).toContain('4 h')
    expect(done.arrow).toBe('down')
    expect(done.text).toContain('3 cards done')

    // Equal weeks: the number, no arrow.
    const stepIn = tile(container, 'step-in-rate')
    expect(stepIn.text).toContain('20%')
    expect(stepIn.arrow).toBeNull()
    expect(stepIn.text).toContain('same as 20% the 7 days before')
  })

  it('a workspace with no data shows "No data yet" for every number, never zero', async () => {
    responses['/admin/workspaces/empty/scorecard'] = scorecard('empty', {})
    const { container } = await render(<WorkspaceScorecard slug="empty" />)
    expect(container.querySelector('[data-testid="workspace-scorecard-empty"]')).toBeTruthy()
    for (const id of ['rollback-rate', 'request-to-done', 'step-in-rate']) {
      const t = tile(container, id)
      expect(t.text).toContain('No data yet')
      expect(t.text).not.toContain('0%')
      expect(t.arrow).toBeNull()
    }
  })

  it('this week has data but the week before has none: the number with no arrow', async () => {
    responses['/admin/workspaces/acme/scorecard'] = scorecard('acme', { rollback_rate: metric(0, null), step_in_rate: metric(null, 0.5) })
    const { container } = await render(<WorkspaceScorecard slug="acme" />)
    const rollback = tile(container, 'rollback-rate')
    expect(rollback.text).toContain('0%')
    expect(rollback.arrow).toBeNull()
    expect(rollback.text).not.toContain('the 7 days before')
    // No data this week, even with data the week before: "No data yet".
    expect(tile(container, 'step-in-rate').text).toContain('No data yet')
  })

  it('asks only for its own workspace, and says so when the read fails', async () => {
    const { container } = await render(<WorkspaceScorecard slug="beta" />)
    expect(container.textContent).toContain('The scorecard could not be loaded.')
    expect(get.mock.calls.map(c => c[0])).toEqual(['/admin/workspaces/beta/scorecard'])
  })
})

describe('scorecard formatting and comparison', () => {
  it('direction: up, down, same, and none when either week has no data', () => {
    expect(scorecardDirection(2, 1)).toBe('up')
    expect(scorecardDirection(1, 2)).toBe('down')
    expect(scorecardDirection(1, 1)).toBe('same')
    expect(scorecardDirection(1, null)).toBeNull()
    expect(scorecardDirection(null, 1)).toBeNull()
  })
  it('formats rates and durations in plain words', () => {
    expect(formatScorecardRate(0)).toBe('0%')
    expect(formatScorecardRate(0.034)).toBe('3.4%')
    expect(formatScorecardRate(0.5)).toBe('50%')
    expect(formatScorecardDuration(20_000)).toBe('< 1 min')
    expect(formatScorecardDuration(45 * 60_000)).toBe('45 min')
    expect(formatScorecardDuration(3.5 * 3_600_000)).toBe('3.5 h')
    expect(formatScorecardDuration(50.4 * 3_600_000)).toBe('2.1 d')
  })
})
