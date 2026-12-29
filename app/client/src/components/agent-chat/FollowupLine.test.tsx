// @vitest-environment jsdom
/**
 * obj 901392 — the "Follow-up scheduled for HH:MM" line a bot's
 * schedule_followup call leaves in the chat. While the follow-up waits the
 * person sees when it fires and a Cancel control; once it ran, was cancelled or
 * was dropped, the line says so and there is nothing to press.
 *
 * obj 904928 — the note is the bot's instruction to itself and is never shown:
 * not on this line, and not on the line a fired follow-up leaves ("Checking on
 * card #N", linked to the card).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, click, render } from '../../test/render'
import { FollowupFiredLine, FollowupLine, ToolLine } from './ChatItems'
import { MessageRow } from './MessageRow'
import { mergeThread } from './AgentChatPage'
import type { ChatAgentInfo, ChatFollowup, ChatMessage, ThreadResponse } from './types'

afterEach(async () => {
  await cleanup()
})

const base: ChatFollowup = {
  id: 12,
  status: 'pending',
  note: 'Check card #901391 and tell Operator whether the PR is green.',
  card_id: null,
  when_card_changes: false,
  due_at: '2026-11-18T12:10:00Z',
  hop: 1,
  thread_id: null,
  fire_reason: null,
  end_reason: null,
  created_at: '2026-11-18T12:00:00Z',
  fired_at: null,
  finished_at: null,
}
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

describe('FollowupLine', () => {
  it('a waiting follow-up shows when it fires and Cancel, and NOT the note', async () => {
    const onCancel = vi.fn(async () => undefined)
    const view = await render(<FollowupLine followup={base} onCancel={onCancel} />)
    const line = view.container.querySelector('[data-testid="followup-line"]')!
    expect(line.getAttribute('data-status')).toBe('pending')
    expect(line.textContent).toBe(`Follow-up scheduled for ${hhmm(base.due_at)}Cancel`)
    expect(line.textContent).not.toContain('tell Operator whether the PR is green')
    const button = line.querySelector('button')!
    expect(button.textContent).toContain('Cancel')
    await click(button)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledWith(base)
  })

  it('says so when it also fires early on a card change', async () => {
    const view = await render(<FollowupLine followup={{ ...base, card_id: 901391, when_card_changes: true }} onCancel={async () => undefined} />)
    expect(view.container.textContent).toContain(`Follow-up scheduled for ${hhmm(base.due_at)} (or sooner if card #901391 changes)`)
    expect(view.container.querySelector('[data-testid="followup-card-link"]')!.getAttribute('href')).toBe('/o/901391')
    expect(view.container.textContent).not.toContain('tell Operator whether the PR is green')
  })

  it('a follow-up about a card links the card even with no early firing', async () => {
    const view = await render(<FollowupLine followup={{ ...base, card_id: 901391 }} onCancel={async () => undefined} />)
    expect(view.container.textContent).toContain(`Follow-up scheduled for ${hhmm(base.due_at)} · card #901391`)
    expect(view.container.querySelector('[data-testid="followup-card-link"]')!.getAttribute('href')).toBe('/o/901391')
  })

  it.each([
    [{ status: 'fired', fired_at: '2026-11-18T12:10:05Z', fire_reason: 'due' }, `Follow-up ran at ${hhmm('2026-11-18T12:10:05Z')}`],
    [{ status: 'fired', fired_at: '2026-11-18T12:04:00Z', fire_reason: 'card_changed' }, '(the card changed)'],
    [{ status: 'cancelled', end_reason: 'person' }, 'Follow-up cancelled by you'],
    [{ status: 'cancelled', end_reason: 'bot' }, 'Follow-up cancelled by the agent'],
    [{ status: 'dropped', end_reason: 'the chat it was set in was cleared or deleted' }, 'Follow-up dropped (the chat it was set in was cleared or deleted)'],
    [{ status: 'failed', end_reason: 'no AI seat' }, 'Follow-up could not run (no AI seat)'],
  ] as [Partial<ChatFollowup>, string][])('a finished follow-up (%j) has no Cancel', async (over, text) => {
    const view = await render(<FollowupLine followup={{ ...base, ...over }} onCancel={async () => undefined} />)
    expect(view.container.textContent).toContain(text)
    expect(view.container.textContent).not.toContain('tell Operator whether the PR is green')
    expect(view.container.querySelector('button')).toBeNull()
  })
})

describe('obj 904928: the rendered chat shows a short status, never the raw follow-up note', () => {
  const RAW = 'Follow-up #89 fired early (card #904921 changed): Now: card_read #904921; if it is in review restart the card once and tell Operator.'
  const agent: ChatAgentInfo = { slug: 'ok-dev', name: 'Operation Kit Dev', description: '', avatar: 'OK', colour: 'blue', tools: [], provider: null, model: null, example_prompts: [], how_to_use: '', version: '1.0.0', author: 'Test' } as unknown as ChatAgentInfo
  const fired = (over: Partial<ChatMessage> = {}): ChatMessage => ({
    id: 7, role: 'tool', content: 'Checking on card #904921', provider: null, model: null, tool_name: 'followup_wake',
    meta: { kind: 'followup_fired', ok: true, followup_id: 89, objective_id: 904921 }, created_at: '2026-12-22T10:03:00Z', images: [], ...over,
  } as ChatMessage)
  const noop = async () => undefined

  it('a fired follow-up is "Checking on card #N" with a link to the card', async () => {
    const view = await render(<MessageRow m={fired()} agent={agent} onSend={noop} onDiscard={noop} onSave={noop} />)
    const line = view.container.querySelector('[data-testid="followup-fired-line"]')!
    expect(line.textContent).toBe('Checking on card #904921')
    expect(line.querySelector('[data-testid="followup-card-link"]')!.getAttribute('href')).toBe('/o/904921')
  })

  it('even a row that still carries the raw note (an older server) renders the short status and none of the note', async () => {
    const view = await render(<MessageRow m={fired({ content: RAW })} agent={agent} onSend={noop} onDiscard={noop} onSave={noop} />)
    expect(view.container.textContent).toBe('Checking on card #904921')
    expect(view.container.textContent).not.toContain('card_read')
    expect(view.container.textContent).not.toContain('restart the card once')
    expect(view.container.textContent).not.toContain('Follow-up #89 fired early')
  })

  it('a follow-up about no card reads "Running a scheduled check"', async () => {
    const view = await render(<FollowupFiredLine m={fired({ content: RAW, meta: { kind: 'followup_fired', ok: true, followup_id: 89 } })} />)
    expect(view.container.textContent).toBe('Running a scheduled check')
    expect(view.container.querySelector('a')).toBeNull()
  })

  it('the scheduling line in the conversation is "Follow-up scheduled for HH:MM" with no note text', async () => {
    const stored: ChatMessage = { id: 6, role: 'tool', content: 'Follow-up scheduled for 10:03', provider: null, model: null, tool_name: 'schedule_followup', meta: { ok: true, followup_id: 89 }, created_at: '2026-12-22T09:53:00Z', images: [] } as ChatMessage
    const live: ChatFollowup = { ...base, id: 89, due_at: '2026-12-22T10:03:00Z', note: 'Now: card_read #904921; restart the card once' }
    const view = await render(<MessageRow m={stored} agent={agent} followup={live} onCancelFollowup={noop} onSend={noop} onDiscard={noop} onSave={noop} />)
    expect(view.container.textContent).toBe(`Follow-up scheduled for ${hhmm('2026-12-22T10:03:00Z')}Cancel`)
    expect(view.container.textContent).not.toContain('card_read')
    // With no live state for it (an older reply, another lane) the plain tool line is the server's short status.
    const plain = await render(<ToolLine m={stored} />)
    expect(plain.container.textContent).toBe('Follow-up scheduled for 10:03')
  })
})

describe('mergeThread keeps the newest state of a follow-up', () => {
  it('a re-read that reports it fired replaces the waiting copy', () => {
    const before: ThreadResponse = { messages: [], drafts: [], cards: [], followups: [base] }
    const after = mergeThread(before, { messages: [], drafts: [], cards: [], followups: [{ ...base, status: 'fired', fired_at: '2026-11-18T12:10:05Z' }] })
    expect(after.followups).toEqual([expect.objectContaining({ id: 12, status: 'fired' })])
    // An older server that sends no follow-ups leaves what is known in place.
    expect(mergeThread(before, { messages: [], drafts: [], cards: [] }).followups).toEqual([base])
  })
})
