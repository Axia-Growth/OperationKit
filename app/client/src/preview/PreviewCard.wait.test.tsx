// @vitest-environment jsdom
/**
 * obj 902850 (L-27 B3): a board card that only waits on the system says so in
 * plain words on its chip (Waiting for seat / Retrying / Blocked), sits in
 * Working with no "live" dot, and offers no review moves.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { Objective, RuntimeWait } from '@operationkit/shared'
import { cleanup, render } from '../test/render'

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(() => Promise.resolve([])), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

import { PreviewCard, cardChipOf, BOARD_CARD_ROWS } from './PreviewCard'
import { boardLaneOf } from '../lib/boardColumns'

const seat: RuntimeWait = { state: 'waiting_for_seat', reason: 'Every Codex account is busy or at its limit. This card starts again on its own when one is free.', since: '2026-12-11T06:00:00.000Z' }
const retry: RuntimeWait = { state: 'retrying', reason: 'The AI service was overloaded. Trying again on its own (attempt 2 of 4).' }
const disk: RuntimeWait = { state: 'blocked', reason: 'The server is out of disk space. This card restarts on its own once space is back.' }

function card(status: Objective['status'], extra: Record<string, unknown> = {}): Objective {
  return {
    id: 902850, title: 'Truthful runtime states', status, session_id: null, workspace: 'operationkit',
    project: 'operationkit', parent_id: null, has_blockers: 0, assigned_usernames: [], created_by_username: 'admin',
    owner_bot: 'Operation Kit Dev', bot_owner: 'Operation Kit Dev', bot_owner_name: 'Operation Kit Dev',
    updated_at: new Date(Date.now() - 12 * 60_000).toISOString(), created_at: '2026-12-11 06:00:00', ...extra,
  } as unknown as Objective
}

afterEach(cleanup)

async function show(o: Objective) {
  const r = await render(<PreviewCard objective={o} onOpen={() => {}} onChangeStatus={() => {}} />)
  return r.container.querySelector<HTMLElement>('[data-testid="board-card"]')!
}

describe('cardChipOf with a waiting state', () => {
  it('says the wait in plain words, with the reason for the tooltip', () => {
    expect(cardChipOf(card('working', { session_id: 'cc-1-1', runtime_wait: seat }))).toEqual({ tone: 'warn', label: 'Waiting for seat', title: seat.reason })
    expect(cardChipOf(card('working', { runtime_wait: retry }))).toEqual({ tone: 'warn', label: 'Retrying', title: retry.reason })
    expect(cardChipOf(card('review', { runtime_wait: disk }))).toEqual({ tone: 'bad', label: 'Blocked', title: disk.reason })
    expect(cardChipOf(card('queue', { runtime_wait: seat })).label).toBe('Waiting for seat')
  })

  it('a waiting review card never says Ready for review', () => {
    const o = card('review', { ai_review_verdict: 'pass', runtime_wait: seat })
    expect(boardLaneOf(o)).toBe('working')
    expect(cardChipOf(o).label).toBe('Waiting for seat')
  })

  it("leaves every other chip alone: no wait, a plain queued card, and a card that needs the person", () => {
    expect(cardChipOf(card('working', { session_id: 'cc-1-1' })).label).toBe('Working')
    expect(cardChipOf(card('review', { ai_review_verdict: 'pass' })).label).toBe('Ready for review')
    expect(cardChipOf(card('queue', { runtime_wait: { state: 'queued', reason: 'Not started yet.' } })).label).toBe('Queued')
    expect(cardChipOf(card('review', { runtime_wait: seat, has_open_decision: true })).label).toBe('Needs you')
    expect(cardChipOf(card('done', { runtime_wait: seat })).label).toBe('Done')
  })
})

describe('PreviewCard in a waiting state', () => {
  it('working + waiting for a seat: Working lane, waiting chip with its reason, no live dot, no moves', async () => {
    const el = await show(card('working', { session_id: 'cc-902850-1', runtime_wait: seat }))
    expect(el.getAttribute('data-lane')).toBe('working')
    expect(el.getAttribute('data-wait')).toBe('waiting_for_seat')
    expect(el.getAttribute('data-live')).toBeNull()
    expect(el.querySelector('[data-testid="card-live"]')).toBeNull()
    const chip = el.querySelector<HTMLElement>('[data-testid="card-wait"]')!
    expect(chip.getAttribute('title')).toBe(seat.reason)
    expect(chip.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('warn')
    expect(chip.textContent).toContain('Waiting for seat')
    expect(el.querySelector('[data-testid="card-actions"]')).toBeNull()
    // Still the one card layout every lane uses.
    for (const row of BOARD_CARD_ROWS) expect(el.querySelector(`[data-testid="${row}"]`)).not.toBeNull()
  })

  it('a review card that is only waiting sits in Working and offers no Mark done', async () => {
    const el = await show(card('review', { ai_review_verdict: 'pass', runtime_wait: retry }))
    expect(el.getAttribute('data-lane')).toBe('working')
    expect(el.querySelector('[data-testid="card-wait"]')?.textContent).toContain('Retrying')
    expect(el.textContent).not.toContain('Review')
    expect(el.querySelector('[data-testid="card-actions"]')).toBeNull()
  })

  it('a card that is not waiting is unchanged: live dot, lane chip, no wait marker', async () => {
    const el = await show(card('working', { session_id: 'cc-902850-1', runtime_wait: null }))
    expect(el.getAttribute('data-wait')).toBeNull()
    expect(el.getAttribute('data-live')).toBe('1')
    expect(el.querySelector('[data-testid="card-wait"]')).toBeNull()
    expect(el.querySelector('[data-testid="card-chip"]')?.textContent).toContain('Working')
  })
})
