// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act } from 'react'
import type { CardVerification, VerificationChecks, VerificationPr } from '../../../../shared/card-verification'
import { cleanup, click, render } from '../../test/render'

/* Verification strip (L-27 B2, obj 902848). Every state the strip can show:
   no PR, an open PR with checks still running, failed checks, a merged PR,
   checks GitHub could not read, AI review pass / fail / blocked / pending /
   none, and with or without ARTIFACT.md. Plus the fetch wrapper: loading,
   a failed read, an older server, and "Check again". */

const apiGet = vi.fn((_url: string): Promise<unknown> => Promise.resolve({}))
const apiPost = vi.fn((_url: string, _body?: unknown): Promise<unknown> => Promise.resolve({ ok: true }))
vi.mock('../../lib/api', () => ({ api: { get: (url: string) => apiGet(url), post: (url: string, body?: unknown) => apiPost(url, body) } }))

const { VerificationStrip, VerificationStripView, mergeStateText } = await import('./VerificationStrip')

const checks = (over: Partial<VerificationChecks> = {}): VerificationChecks => ({
  state: 'passed', failed: [], pending: [], merge_state: 'CLEAN', checked_at: new Date().toISOString(), ...over,
})
const pr = (over: Partial<VerificationPr> = {}): VerificationPr => ({
  number: 1190, url: 'https://github.com/acme/app/pull/1190', repo: 'acme/app', title: 'Verification strip', state: 'open', checks: checks(), ...over,
})
const data = (over: Partial<CardVerification> = {}): CardVerification => ({
  objective_id: 902848,
  status: 'review',
  prs: [pr()],
  review: { verdict: 'pass', findings: '[PASS] Tests ran and passed.', findings_truncated: false, pending: false, iteration: 1, head_sha: 'abc1234' },
  artifact: { exists: true, preview: '# Delivered\n\nThe strip is in three places.', truncated: false, size: 44, modified_at: '2026-12-11T06:00:00Z' },
  ...over,
})

const q = (root: Element, id: string) => root.querySelector(`[data-testid="${id}"]`)
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const chip = (root: Element, key: string) => root.querySelector(`[data-chip="${key}"]`)
const chipOf = (root: Element, key: string) => ({ text: text(chip(root, key)), tone: chip(root, key)?.getAttribute('data-tone') })

async function view(d: CardVerification, open = false) {
  const { container } = await render(<VerificationStripView data={d} defaultOpen={open} />)
  return container
}

beforeEach(() => { apiGet.mockReset(); apiPost.mockReset(); apiPost.mockResolvedValue({ ok: true }) })
afterEach(async () => { await cleanup() })

describe('VerificationStripView: the compact line', () => {
  it('is compact by default and opens on Show details', async () => {
    const c = await view(data())
    expect(q(c, 'verification-details')).toBeNull()
    expect(chipOf(c, 'pr')).toEqual({ text: 'PR 1190 open, not merged', tone: 'warn' })
    expect(chipOf(c, 'checks')).toEqual({ text: 'Checks passed', tone: 'ok' })
    expect(chipOf(c, 'review')).toEqual({ text: 'AI review passed', tone: 'ok' })
    expect(chipOf(c, 'artifact')).toEqual({ text: 'ARTIFACT.md', tone: 'neutral' })
    const toggle = q(c, 'verification-toggle')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click(toggle)
    expect(q(c, 'verification-toggle')!.getAttribute('aria-expanded')).toBe('true')
    expect(q(c, 'verification-details')).not.toBeNull()
    await click(q(c, 'verification-toggle'))
    expect(q(c, 'verification-details')).toBeNull()
  })

  it('no pull request: says so, with no checks chip', async () => {
    const c = await view(data({ prs: [] }), true)
    expect(chipOf(c, 'pr')).toEqual({ text: 'No pull request', tone: 'neutral' })
    expect(chip(c, 'checks')).toBeNull()
    expect(text(q(c, 'verification-no-pr'))).toBe('This card has no pull request.')
    expect(q(c, 'verification-refresh')).toBeNull()
  })

  it('nothing at all to verify is one quiet line with no details', async () => {
    const c = await view(data({
      prs: [],
      review: { verdict: null, findings: null, findings_truncated: false, pending: false, iteration: 0, head_sha: null },
      artifact: { exists: false, preview: null, truncated: false, size: null, modified_at: null },
    }), true)
    expect(text(q(c, 'verification-empty'))).toBe('Nothing to verify yet: no pull request, no AI review and no ARTIFACT.md.')
    expect(q(c, 'verification-toggle')).toBeNull()
    expect(q(c, 'verification-details')).toBeNull()
  })
})

describe('VerificationStripView: pull requests and checks', () => {
  it('open PR with checks still running: a warning, and the running checks by name', async () => {
    const c = await view(data({ prs: [pr({ checks: checks({ state: 'pending', pending: ['unit (server)', 'build'], merge_state: 'BLOCKED' }) })] }), true)
    expect(chipOf(c, 'checks')).toEqual({ text: '2 checks still running', tone: 'warn' })
    const row = q(c, 'verification-pr')!
    expect(row.getAttribute('data-checks')).toBe('pending')
    expect(text(row)).toContain('Still running: unit (server), build')
    expect(text(row)).toContain('GitHub is blocking the merge')
    expect(text(row)).toContain('Read from GitHub')
  })

  it('failed checks: red, and the failed checks by name', async () => {
    const c = await view(data({ prs: [pr({ checks: checks({ state: 'failed', failed: ['gate'], pending: ['lint'], merge_state: 'BLOCKED' }) })] }), true)
    expect(chipOf(c, 'checks')).toEqual({ text: '1 check failed', tone: 'bad' })
    expect(text(q(c, 'verification-pr'))).toContain('Failed: gate')
    expect(text(q(c, 'verification-pr'))).toContain('Still running: lint')
  })

  it('merged PR: green, with a link to the pull request and no merge hint', async () => {
    const c = await view(data({ prs: [pr({ state: 'merged', checks: checks({ merge_state: null }) })] }), true)
    expect(chipOf(c, 'pr')).toEqual({ text: 'PR 1190 merged', tone: 'ok' })
    const row = q(c, 'verification-pr')!
    expect(row.getAttribute('data-pr-state')).toBe('merged')
    expect(row.querySelector('a')!.getAttribute('href')).toBe('https://github.com/acme/app/pull/1190')
    expect(text(row)).not.toContain('GitHub says')
  })

  it('checks GitHub could not read are a warning with the reason, never shown as passed', async () => {
    const c = await view(data({ prs: [pr({ checks: checks({ state: 'unreadable', merge_state: null, checked_at: null, reason: 'GitHub could not be read just now, so the checks are not known.' }) })] }), true)
    expect(chipOf(c, 'checks')).toEqual({ text: 'Checks could not be read', tone: 'warn' })
    expect(text(q(c, 'verification-pr'))).toContain('GitHub could not be read just now')
    expect(text(c)).not.toContain('Checks passed')
    expect(text(q(c, 'verification-pr'))).not.toContain('Read from GitHub')
  })

  it('a PR with no checks reported is neutral, not green', async () => {
    const c = await view(data({ prs: [pr({ checks: checks({ state: 'none' }) })] }))
    expect(chipOf(c, 'checks')).toEqual({ text: 'No checks reported', tone: 'neutral' })
  })

  it('several PRs: a count on the line, every PR in the list, and the worst check state wins', async () => {
    const c = await view(data({ prs: [
      pr({ number: 12, state: 'merged' }),
      pr({ number: 13, state: 'open', checks: checks({ state: 'failed', failed: ['gate'] }) }),
      pr({ number: 14, state: 'closed', url: null, title: null, checks: checks({ state: 'not_read', checked_at: null, reason: 'Only the newest 5 pull requests are checked here.' }) }),
    ] }), true)
    expect(chipOf(c, 'pr')).toEqual({ text: '3 pull requests, 1 merged', tone: 'bad' })
    expect(chipOf(c, 'checks').tone).toBe('bad')
    const rows = [...c.querySelectorAll('[data-testid="verification-pr"]')]
    expect(rows.map(r => r.getAttribute('data-pr-state'))).toEqual(['merged', 'open', 'closed'])
    expect(text(rows[2])).toContain('closed, not merged')
    expect(text(rows[2])).toContain('Only the newest 5 pull requests are checked here.')
  })

  it('Check again calls back and shows only with a pull request', async () => {
    const onRefresh = vi.fn()
    const { container } = await render(<VerificationStripView data={data()} defaultOpen onRefresh={onRefresh} />)
    await click(q(container, 'verification-refresh'))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('puts GitHub merge states in plain words', () => {
    expect(mergeStateText('CLEAN')).toBe('GitHub says it can be merged.')
    expect(mergeStateText('BEHIND')).toBe('The branch is behind main.')
    expect(mergeStateText('DIRTY')).toBe('The branch has conflicts with main.')
    expect(mergeStateText('UNKNOWN')).toBeNull()
    expect(mergeStateText(null)).toBeNull()
  })
})

describe('VerificationStripView: AI review', () => {
  const review = (over: Partial<CardVerification['review']>) => data({ review: { ...data().review, ...over } })

  it('pass: green, with the findings', async () => {
    const c = await view(review({}), true)
    expect(q(c, 'verification-review')!.getAttribute('data-verdict')).toBe('pass')
    expect(text(q(c, 'verification-findings'))).toBe('[PASS] Tests ran and passed.')
  })

  it('fail: red, with the findings and the round', async () => {
    const c = await view(review({ verdict: 'fail', findings: '[FAIL] The export button does nothing.', iteration: 3, findings_truncated: true }), true)
    expect(chipOf(c, 'review')).toEqual({ text: 'AI review failed', tone: 'bad' })
    expect(text(q(c, 'verification-findings'))).toBe('[FAIL] The export button does nothing.')
    expect(text(q(c, 'verification-review'))).toContain('Review round 3')
    expect(text(q(c, 'verification-review'))).toContain('Showing the first part of the findings.')
  })

  it('blocked: a warning that the review could not check the work', async () => {
    const c = await view(review({ verdict: 'blocked', findings: null }), true)
    expect(chipOf(c, 'review')).toEqual({ text: 'AI review could not check the work', tone: 'warn' })
    expect(text(q(c, 'verification-review'))).toContain('The review gave no written findings.')
  })

  it('not finished yet: a warning, not a pass', async () => {
    const c = await view(review({ verdict: null, findings: null, pending: true }), true)
    expect(chipOf(c, 'review')).toEqual({ text: 'AI review not finished', tone: 'warn' })
    expect(q(c, 'verification-review')!.getAttribute('data-verdict')).toBe('pending')
    expect(text(q(c, 'verification-review'))).toContain('has not given a verdict yet')
  })

  it('none: neutral, and says the work is the person\'s to check', async () => {
    const c = await view(review({ verdict: null, findings: null, pending: false }), true)
    expect(chipOf(c, 'review')).toEqual({ text: 'No AI review', tone: 'neutral' })
    expect(q(c, 'verification-review')!.getAttribute('data-verdict')).toBe('none')
    expect(text(q(c, 'verification-review'))).toContain('No AI review ran on this card')
  })
})

describe('VerificationStripView: ARTIFACT.md', () => {
  it('shows a rendered preview and says when it is only the first part', async () => {
    const c = await view(data({ artifact: { exists: true, preview: '# Delivered\n\n<script>alert(1)</script> done', truncated: true, size: 9000, modified_at: null } }), true)
    const preview = q(c, 'verification-artifact-preview')!
    expect(text(preview)).toContain('Delivered')
    expect(preview.querySelector('script')).toBeNull()
    expect(text(q(c, 'verification-artifact'))).toContain('Showing the first part of the file.')
    expect(c.querySelector('a[href="/o/902848"]')).not.toBeNull()
  })

  it('no artifact: says so on the line and in the details', async () => {
    const c = await view(data({ artifact: { exists: false, preview: null, truncated: false, size: null, modified_at: null } }), true)
    expect(chipOf(c, 'artifact')).toEqual({ text: 'No ARTIFACT.md', tone: 'neutral' })
    expect(q(c, 'verification-artifact')!.getAttribute('data-exists')).toBe('0')
    expect(text(q(c, 'verification-artifact'))).toContain('This card has no ARTIFACT.md.')
    expect(q(c, 'verification-artifact-preview')).toBeNull()
  })
})

describe('VerificationStrip: loading the data', () => {
  it('reads the card\'s verification route once and renders it', async () => {
    apiGet.mockResolvedValue(data())
    const { container } = await render(<VerificationStrip objectiveId={902848} />)
    expect(apiGet.mock.calls.map(c => c[0])).toEqual(['/objectives/902848/verification'])
    expect(q(container, 'verification-strip')!.getAttribute('data-objective-id')).toBe('902848')
  })

  it('shows a loading line first', async () => {
    let done: (v: unknown) => void = () => {}
    apiGet.mockReturnValue(new Promise(r => { done = r }))
    const { container } = await render(<VerificationStrip objectiveId={7} />)
    expect(text(q(container, 'verification-loading'))).toBe('Loading pull request, checks and review…')
    await act(async () => { done(data({ objective_id: 7 })) })
    expect(q(container, 'verification-strip')).not.toBeNull()
  })

  it('a failed read says so and can be tried again; it never shows a guessed state', async () => {
    apiGet.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(data())
    const { container } = await render(<VerificationStrip objectiveId={902848} />)
    expect(text(q(container, 'verification-error'))).toContain('could not be loaded')
    expect(q(container, 'verification-chips')).toBeNull()
    await click(q(container, 'verification-error')!.querySelector('button'))
    expect(q(container, 'verification-strip')).not.toBeNull()
  })

  it('a server without the route (nothing usable back) shows nothing', async () => {
    apiGet.mockResolvedValue({})
    const { container } = await render(<VerificationStrip objectiveId={902848} />)
    expect(container.textContent).toBe('')
  })

  it('Check again asks the server for a fresh GitHub read; a changed refreshKey re-reads without forcing one', async () => {
    apiGet.mockResolvedValue(data())
    const r = await render(<VerificationStrip objectiveId={902848} refreshKey="review" defaultOpen />)
    await click(q(r.container, 'verification-refresh'))
    await r.rerender(<VerificationStrip objectiveId={902848} refreshKey="done" defaultOpen />)
    expect(apiGet.mock.calls.map(c => c[0])).toEqual([
      '/objectives/902848/verification',
      '/objectives/902848/verification?refresh=1',
      '/objectives/902848/verification',
    ])
  })
})

/* obj 902852 (L-27 B3 follow-up): a parked review is never a dead end. The
   strip offers "Ask for another AI review" only when the server says one can be
   asked for; asking starts a reviewer and never shows a pass by itself. */
describe('VerificationStrip: asking for an AI review', () => {
  const failed = (request: 'first' | 'again' | null | undefined) => data({
    review: { verdict: request === 'first' ? null : 'fail', findings: request === 'first' ? null : '[FAIL] crit-2 was not re-checked.', findings_truncated: false, pending: false, iteration: 2, head_sha: null, request },
  })

  it('no button when the server does not offer one (a pass, a stale verdict, an older server)', async () => {
    for (const d of [data(), failed(null), failed(undefined)]) {
      apiGet.mockResolvedValue(d)
      const { container } = await render(<VerificationStrip objectiveId={902848} defaultOpen />)
      expect(q(container, 'verification-request-review')).toBeNull()
      await cleanup()
    }
  })

  it('a failed or blocked review that can be reviewed again: the button says so, starts a reviewer, and re-reads the card', async () => {
    apiGet.mockResolvedValueOnce(failed('again')).mockResolvedValue(data({ review: { verdict: null, findings: null, findings_truncated: false, pending: true, iteration: 3, head_sha: null, request: null } }))
    const { container } = await render(<VerificationStrip objectiveId={902848} defaultOpen />)
    const button = q(container, 'verification-request-review')!
    expect(text(button)).toBe('Ask for another AI review')
    expect(text(q(container, 'verification-review'))).toContain('A new reviewer checks the whole card again. The work is not run again.')
    await click(button)
    expect(apiPost.mock.calls).toEqual([['/objectives/902848/request-review', {}]])
    expect(text(q(container, 'verification-review-started'))).toBe('A new AI review has started. Its verdict will show here when it is done. Nothing passes until then.')
    expect(q(container, 'verification-request-review')).toBeNull()
    // The card is read again: it shows a review in progress, never a pass.
    expect(apiGet.mock.calls.map(c => c[0])).toEqual(['/objectives/902848/verification', '/objectives/902848/verification'])
    expect(chipOf(container, 'review')).toEqual({ text: 'AI review not finished', tone: 'warn' })
  })

  it('a card with no review yet (for example one with no pull request): the button asks for a first review', async () => {
    apiGet.mockResolvedValue({ ...failed('first'), prs: [] })
    const { container } = await render(<VerificationStrip objectiveId={902848} defaultOpen />)
    expect(text(q(container, 'verification-request-review'))).toBe('Ask for an AI review')
  })

  it('a refusal is shown in the server\'s words and the button stays', async () => {
    apiGet.mockResolvedValue(failed('again'))
    apiPost.mockRejectedValue(new Error('No review was started for card #902848: the session cap is full; try again when a slot frees.'))
    const { container } = await render(<VerificationStrip objectiveId={902848} defaultOpen />)
    await click(q(container, 'verification-request-review'))
    expect(text(q(container, 'verification-review-refused'))).toContain('the session cap is full')
    expect(q(container, 'verification-request-review')).not.toBeNull()
    expect(q(container, 'verification-review-started')).toBeNull()
  })
})
