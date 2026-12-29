// @vitest-environment jsdom
/**
 * obj 904934 — Mark done and Send back wait behind Undo.
 *
 * Both moves start things on the server that cannot be reversed (a worker is
 * stopped or started), so Undo must mean "nothing was ever sent", not a second
 * request. These tests pin that: no commit before the window ends, none at all
 * after Undo, exactly one otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '../components/ui/Toaster'
import { MARK_DONE_ACTION, SEND_BACK_ACTION, STATUS_ACTIONS, type StatusAction } from './statusActions'
import {
  STATUS_UNDO_MS, flushStatusMoves, isUndoableMove, pendingStatusMove, requestStatusMove, undoStatusMove,
} from './undoableStatus'

const REOPEN = STATUS_ACTIONS.done[0]
const START = STATUS_ACTIONS.queue[0]

/** Press the Undo button of the toast that is showing. */
async function pressUndo() {
  const t = toast.toasts().find(x => x.action?.label === 'Undo')
  if (!t?.action?.onAction) throw new Error('no Undo toast')
  await (t.action.onAction as () => unknown)()
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  flushStatusMoves()
  toast.dismiss()
  vi.useRealTimers()
})

describe('undo for Mark done and Send back (obj 904934)', () => {
  it('only Mark done and Send back wait for Undo', () => {
    expect(isUndoableMove(MARK_DONE_ACTION)).toBe(true)
    expect(isUndoableMove(SEND_BACK_ACTION)).toBe(true)
    // Mark done from Working (the card page header) is the same move.
    expect(isUndoableMove(STATUS_ACTIONS.working[0])).toBe(true)
    expect(isUndoableMove(REOPEN)).toBe(false)
    expect(isUndoableMove(START)).toBe(false)
  })

  it.each<[string, StatusAction]>([['Mark done', MARK_DONE_ACTION], ['Send back', SEND_BACK_ACTION]])(
    '%s: nothing is sent until the Undo window ends, then it is sent once', async (_n, action) => {
      const commit = vi.fn()
      expect(await requestStatusMove({ id: 7, action, commit })).toBe('deferred')
      expect(commit).not.toHaveBeenCalled()
      expect(pendingStatusMove(7)).toBe(action)
      expect(toast.toasts().some(t => t.action?.label === 'Undo')).toBe(true)

      vi.advanceTimersByTime(STATUS_UNDO_MS - 1)
      expect(commit).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(pendingStatusMove(7)).toBeNull()
      // The Undo offer is gone once the move was sent.
      expect(toast.toasts().some(t => t.action?.label === 'Undo')).toBe(false)
    })

  it.each<[string, StatusAction]>([['Mark done', MARK_DONE_ACTION], ['Send back', SEND_BACK_ACTION]])(
    '%s: Undo sends nothing, ever', async (_n, action) => {
      const commit = vi.fn()
      await requestStatusMove({ id: 8, action, commit })
      await pressUndo()
      expect(pendingStatusMove(8)).toBeNull()
      vi.advanceTimersByTime(STATUS_UNDO_MS * 10)
      expect(commit).not.toHaveBeenCalled()
      // Undo cannot be pressed twice, and there is nothing left to undo.
      expect(undoStatusMove(8)).toBe(false)
    })

  it('a second press while one is waiting is ignored (one request at most)', async () => {
    const first = vi.fn(), second = vi.fn()
    await requestStatusMove({ id: 9, action: MARK_DONE_ACTION, commit: first })
    expect(await requestStatusMove({ id: 9, action: SEND_BACK_ACTION, commit: second })).toBe('ignored')
    vi.advanceTimersByTime(STATUS_UNDO_MS)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it('cards wait on their own: undoing one does not touch the other', async () => {
    const a = vi.fn(), b = vi.fn()
    await requestStatusMove({ id: 1, action: MARK_DONE_ACTION, commit: a })
    await requestStatusMove({ id: 2, action: MARK_DONE_ACTION, commit: b })
    expect(undoStatusMove(1)).toBe(true)
    vi.advanceTimersByTime(STATUS_UNDO_MS)
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledTimes(1)
  })

  it('other moves run at once, with no Undo toast, and their error reaches the caller', async () => {
    const commit = vi.fn()
    expect(await requestStatusMove({ id: 3, action: REOPEN, commit })).toBe('committed')
    expect(commit).toHaveBeenCalledTimes(1)
    expect(toast.toasts().some(t => t.action?.label === 'Undo')).toBe(false)
    await expect(requestStatusMove({ id: 3, action: START, commit: () => Promise.reject(new Error('refused')) })).rejects.toThrow('refused')
  })

  it('leaving the page sends what was not undone', async () => {
    const commit = vi.fn()
    await requestStatusMove({ id: 4, action: MARK_DONE_ACTION, commit })
    window.dispatchEvent(new Event('pagehide'))
    expect(commit).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(STATUS_UNDO_MS)
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('a move the server refuses after the window says so in a toast', async () => {
    await requestStatusMove({ id: 5, action: MARK_DONE_ACTION, commit: () => Promise.reject(new Error('Card is locked by a running review')) })
    await vi.advanceTimersByTimeAsync(STATUS_UNDO_MS)
    const err = toast.toasts().find(t => t.type === 'error')
    expect(JSON.stringify(err)).toContain('#5')
    expect(JSON.stringify(err)).toContain('Card is locked by a running review')
  })
})
