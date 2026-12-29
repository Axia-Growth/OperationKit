// @vitest-environment jsdom
/**
 * obj 904934 — Operator's design review (Dec 22): Mark done and Send back sat on
 * every card with no confirmation. They are now in the card's "…" menu, and a
 * press waits behind Undo: nothing is sent to the server until the window
 * ends, so an undone press leaves the card exactly as it was.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import type { Objective } from '@operationkit/shared'

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(() => Promise.resolve([])), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

import { PreviewCard } from './PreviewCard'
import { toast } from '../components/ui/Toaster'
import { flushStatusMoves, pendingStatusMove } from '../lib/undoableStatus'
import { cleanup, click, render } from '../test/render'

const card = (extra: Record<string, unknown> = {}): Objective => ({
  id: 902196, title: 'PR chores, end to end', status: 'review', ai_review_verdict: 'pass',
  session_id: null, workspace: 'operationkit', project: null, parent_id: null, has_blockers: 0,
  assigned_usernames: [], created_by_username: 'admin', owner_bot: 'Operation Kit Dev', bot_owner: 'Operation Kit Dev',
  bot_owner_name: 'Operation Kit Dev', pr_url: null, pr_number: null,
  updated_at: new Date(Date.now() - 12 * 60_000).toISOString(), created_at: '2026-12-07 08:00:00', ...extra,
} as unknown as Objective)

const trigger = () => document.querySelector('[data-testid="card-menu"]') as HTMLElement
const items = () => Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[]
const item = (label: string) => items().find(i => i.textContent?.trim() === label)!
const undoToast = () => toast.toasts().find(t => t.action?.label === 'Undo')

async function openMenu() {
  await click(trigger())
  await vi.waitFor(() => expect(items().length).toBeGreaterThan(0))
}

afterEach(async () => {
  flushStatusMoves()
  toast.dismiss()
  await cleanup()
})

describe('board card "…" menu (obj 904934)', () => {
  it.each(['needs', 'ready'] as const)('%s lane: Mark done and Send back are not on the face and are reachable from the menu', async lane => {
    await render(<PreviewCard objective={card()} lane={lane} onOpen={() => {}} onChangeStatus={() => {}} />)
    const face = Array.from(document.querySelectorAll('[data-testid="board-card"] button')).map(b => b.textContent?.trim())
    expect(face).not.toContain('Mark done')
    expect(face).not.toContain('Send back')
    expect(document.querySelector('[data-testid="card-actions"]')).toBeNull()

    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    await openMenu()
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(items().map(i => i.textContent?.trim())).toEqual(['Send back', 'Mark done'])
  })

  it.each(['Mark done', 'Send back'] as const)(
    '%s from the menu: Undo leaves the card unchanged (no status call at all)', async (label) => {
      const onChangeStatus = vi.fn()
      const onOpen = vi.fn()
      await render(<PreviewCard objective={card()} lane="ready" onOpen={onOpen} onChangeStatus={onChangeStatus} />)
      await openMenu()
      await click(item(label))

      // Pressed, but nothing has been sent: the card is waiting behind Undo.
      expect(onChangeStatus).not.toHaveBeenCalled()
      expect(pendingStatusMove(902196)?.label).toBe(label)
      const t = undoToast()
      expect(t).toBeTruthy()

      await act(async () => { await (t!.action!.onAction as () => unknown)() })
      expect(pendingStatusMove(902196)).toBeNull()
      // Even with every waiting move forced through, the undone one is gone.
      flushStatusMoves()
      expect(onChangeStatus).not.toHaveBeenCalled()
      // Choosing a menu item never opened the card either.
      expect(onOpen).not.toHaveBeenCalled()
    })

  it.each([['Mark done', 'done'], ['Send back', 'working']] as const)(
    '%s from the menu: without Undo the move is sent once, with the right status', async (label, target) => {
      const onChangeStatus = vi.fn()
      await render(<PreviewCard objective={card()} lane="needs" onOpen={() => {}} onChangeStatus={onChangeStatus} />)
      await openMenu()
      await click(item(label))
      expect(onChangeStatus).not.toHaveBeenCalled()
      // The end of the Undo window (see undoableStatus.test.ts for the timing).
      await act(async () => { flushStatusMoves() })
      expect(onChangeStatus).toHaveBeenCalledTimes(1)
      expect(onChangeStatus).toHaveBeenCalledWith(902196, target)
    })

  it('cards in Planning, Working and Done have no menu', async () => {
    for (const [status, lane] of [['planning', 'planning'], ['working', 'working'], ['done', 'done']] as const) {
      const r = await render(<PreviewCard objective={card({ status })} lane={lane} onOpen={() => {}} onChangeStatus={() => {}} />)
      expect(trigger()).toBeNull()
      await r.unmount()
    }
  })
})
