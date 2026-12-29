// @vitest-environment jsdom
/**
 * obj 904934 — Operator's design review (Dec 22), the card page:
 *   - the red Stop sat right next to Send. It now has its own row above the
 *     message box, on the other side from Send, and asks before it stops.
 *   - Mark done and Send back in the header wait behind Undo, as on the board.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createRef } from 'react'
import type { Objective } from '@operationkit/shared'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(() => Promise.resolve({})), post: vi.fn(() => Promise.resolve({})), patch: vi.fn(), del: vi.fn() },
}))

import { Composer } from './Composer'
import { ViewerHeader } from './ViewerHeader'
import { toast } from '../ui/Toaster'
import { flushStatusMoves, pendingStatusMove, undoStatusMove } from '../../lib/undoableStatus'
import { cleanup, click, render } from '../../test/render'

const noop = () => {}

function composer(over: { isActive?: boolean; handleStop?: () => void; handleSendMessage?: () => void; message?: string } = {}) {
  return (
    <Composer
      attachedFiles={[]}
      removeFile={noop}
      sendError={null}
      setSendError={noop}
      fileInputRef={createRef<HTMLInputElement>()}
      handleUpload={noop}
      uploading={false}
      message={over.message ?? 'Please also update the changelog'}
      setMessage={noop}
      messageRef={createRef<HTMLTextAreaElement>()}
      handleSendMessage={over.handleSendMessage ?? noop}
      inputDisabled={false}
      isActive={over.isActive ?? true}
      handleStop={over.handleStop ?? noop}
      interrupting={false}
      sending={false}
    />
  )
}

const stop = () => document.querySelector('[data-testid="composer-stop"]') as HTMLButtonElement | null
const send = () => document.querySelector('[data-testid="composer-send"]') as HTMLButtonElement
const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement | null
const dialogButton = (label: string) => Array.from(dialog()?.querySelectorAll('button') ?? []).find(b => b.textContent?.trim() === label) ?? null
const dialogOpen = () => { const d = dialog(); return !!d && (d as HTMLDialogElement).open !== false && d.getAttribute('data-state') !== 'closed' && d.textContent!.includes('Stop this card?') }

afterEach(async () => {
  flushStatusMoves()
  toast.dismiss()
  await cleanup()
})

describe('card page: Stop is apart from Send and asks first (obj 904934)', () => {
  it('Stop is not in the Send cluster: it has its own row above the message box', async () => {
    await render(composer())
    const actions = document.querySelector('.session-composer-actions')!
    // Send is the only button beside the message box.
    expect(Array.from(actions.querySelectorAll('button')).map(b => b.textContent?.trim())).toEqual(['Send'])
    expect(actions.contains(stop())).toBe(false)
    // Stop: its own row, before the message row in the document, not inside it.
    const stopRow = document.querySelector('[data-testid="composer-stop-row"]')!
    const messageRow = document.querySelector('.session-composer-row')!
    expect(stopRow.contains(stop())).toBe(true)
    expect(messageRow.contains(stop())).toBe(false)
    expect(stopRow.compareDocumentPosition(messageRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Still visibly destructive (the danger variant), Send still the primary.
    expect(stop()!.className).toMatch(/sig-bad|danger/)
    expect(send().className).toMatch(/accent/)
  })

  it('Stop asks for confirmation; cancelling does not stop the card', async () => {
    const handleStop = vi.fn()
    await render(composer({ handleStop }))
    expect(dialogOpen()).toBe(false)
    await click(stop())
    await vi.waitFor(() => expect(dialogOpen()).toBe(true))
    expect(handleStop).not.toHaveBeenCalled()
    await click(dialogButton('Keep working'))
    await act(async () => { await Promise.resolve() })
    expect(handleStop).not.toHaveBeenCalled()
  })

  it('Stop stops the card only after the confirm button', async () => {
    const handleStop = vi.fn()
    await render(composer({ handleStop }))
    await click(stop())
    await vi.waitFor(() => expect(dialogOpen()).toBe(true))
    expect(handleStop).not.toHaveBeenCalled()
    await click(dialogButton('Stop card'))
    await vi.waitFor(() => expect(handleStop).toHaveBeenCalledTimes(1))
  })

  it('Send sends at once: no confirmation, and it never stops the card', async () => {
    const handleStop = vi.fn()
    const handleSendMessage = vi.fn()
    await render(composer({ handleStop, handleSendMessage }))
    await click(send())
    expect(handleSendMessage).toHaveBeenCalledTimes(1)
    expect(dialogOpen()).toBe(false)
    expect(handleStop).not.toHaveBeenCalled()
  })

  it('a card that is not running has no Stop at all', async () => {
    await render(composer({ isActive: false }))
    expect(stop()).toBeNull()
    expect(document.querySelector('[data-testid="composer-stop-row"]')).toBeNull()
  })
})

const review = {
  id: 902196, title: 'PR chores, end to end', status: 'review', agent_context: 'general', workspace: 'operationkit',
  session_id: null, parent_id: null, project: null, session_count: 1, total_cost_usd: 0, pr_url: null, pr_number: null,
  assigned_usernames: [], created_at: '2026-12-07 08:00:00', updated_at: '2026-12-07 09:00:00',
} as unknown as Objective

function header(onChangeStatus: (id: number, s: string) => void, objective: Objective = review) {
  return (
    <ViewerHeader
      objective={objective} isActive={false} connState="live" time="" hasActivity={false}
      skillsInvoked={[]} subagentPersonas={[]} subagentWorkers={[]} agentLabel={s => s}
      showBrief={false} setShowBrief={noop} showCorrection={false} setShowCorrection={noop}
      setCorrectionError={noop} correctionSaved={false} onChangeStatus={onChangeStatus}
      isFull={false} toggleSize={noop} onClose={noop} hideSizeToggle
    />
  )
}
const headerButton = (target: string) => document.querySelector(`[data-testid="header-move-${target}"]`) as HTMLButtonElement

describe('card page header: Mark done and Send back wait behind Undo (obj 904934)', () => {
  it.each([['Mark done', 'done'], ['Send back', 'working']] as const)('%s: Undo leaves the card status unchanged', async (label, target) => {
    const onChangeStatus = vi.fn()
    await render(header(onChangeStatus))
    expect(headerButton(target).textContent?.trim()).toBe(label)
    await click(headerButton(target))
    expect(onChangeStatus).not.toHaveBeenCalled()
    expect(pendingStatusMove(902196)?.label).toBe(label)
    expect(toast.toasts().some(t => t.action?.label === 'Undo')).toBe(true)
    // While it waits, neither move can be pressed again.
    expect(headerButton('done').disabled).toBe(true)
    expect(headerButton('working').disabled).toBe(true)

    await act(async () => { undoStatusMove(902196) })
    flushStatusMoves()
    expect(onChangeStatus).not.toHaveBeenCalled()
    expect(headerButton(target).disabled).toBe(false)
  })

  it('Mark done without Undo is sent once when the window ends', async () => {
    const onChangeStatus = vi.fn()
    await render(header(onChangeStatus))
    await click(headerButton('done'))
    expect(onChangeStatus).not.toHaveBeenCalled()
    await act(async () => { flushStatusMoves() })
    expect(onChangeStatus).toHaveBeenCalledTimes(1)
    expect(onChangeStatus).toHaveBeenCalledWith(902196, 'done')
  })

  it('other header moves (Reopen) are still sent at once', async () => {
    const onChangeStatus = vi.fn()
    await render(header(onChangeStatus, { ...review, status: 'done' } as Objective))
    await click(headerButton('working'))
    expect(onChangeStatus).toHaveBeenCalledWith(902196, 'working')
    expect(toast.toasts().some(t => t.action?.label === 'Undo')).toBe(false)
  })
})
