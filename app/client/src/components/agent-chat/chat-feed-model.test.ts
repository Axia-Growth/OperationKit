import { describe, it, expect } from 'vitest'
import { buildTimeline, foldThreadMessages, foldToolActions, isFoldableAction, isHiddenNotice, type ChatItem } from './chat-feed-model'
import type { ChatMessage } from './types'

/* obj 904930 — what is left out of a conversation and what is folded.
   - an account-switch notice is not part of the timeline; a real failure is
   - the tool actions of one bot turn are ONE `actions` item
   - a failed action is folded with its turn (the row shows it); rows the person
     acts on are never folded */

let nextId = 1
const row = (role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: nextId++, role, content, provider: null, model: null, tool_name: null, meta: null, images: [], created_at: '2026-12-22 10:00:00', ...extra }) as ChatMessage
const tool = (content: string, tool_name: string, meta: ChatMessage['meta'] = { ok: true }, extra: Partial<ChatMessage> = {}) => row('tool', content, { tool_name, meta, ...extra })
const shape = (items: ChatItem[]) =>
  items.map(it => (it.kind === 'message' ? `${it.m.role}:${it.m.content}` : it.kind === 'actions' ? `actions(${it.messages.map(m => m.content).join('|')})` : it.kind))

const NOTICE = 'Seat 4 reached its usage limit, so this reply moved to Seat 8. Nothing was run twice.'
const ALL_LIMITED = 'All 3 Claude accounts are at their usage limit. The first one resets at 9:00 PM EST (in about 38 minutes).'

describe('account-switch notices (obj 904930)', () => {
  it('is hidden only for an error row of kind seat_moved', () => {
    expect(isHiddenNotice(row('error', NOTICE, { meta: { kind: 'seat_moved' } }))).toBe(true)
    // A real failure, with or without a kind, is never hidden.
    expect(isHiddenNotice(row('error', ALL_LIMITED))).toBe(false)
    expect(isHiddenNotice(row('error', 'The AI provider failed: timeout', { meta: { provider_label: 'Claude' } }))).toBe(false)
    expect(isHiddenNotice(row('error', 'Stopped.', { meta: { kind: 'stopped' } }))).toBe(false)
    expect(isHiddenNotice(row('error', 'x', { meta: { kind: 'text_tool_not_run' } }))).toBe(false)
    expect(isHiddenNotice(row('error', 'x', { meta: { kind: 'card_wake_failed' } }))).toBe(false)
    // The kind on another role does not hide the row.
    expect(isHiddenNotice(row('assistant', NOTICE, { meta: { kind: 'seat_moved' } }))).toBe(false)
  })

  it('the timeline leaves the notice out and keeps the failure', () => {
    const items = buildTimeline([
      row('user', 'hello'),
      row('error', NOTICE, { meta: { kind: 'seat_moved' } }),
      row('assistant', 'Hi.'),
      row('user', 'again'),
      row('error', ALL_LIMITED),
    ])
    expect(shape(items)).toEqual(['user:hello', 'assistant:Hi.', 'user:again', `error:${ALL_LIMITED}`])
  })

  it('a reply thread leaves the notice out too', () => {
    const items = foldThreadMessages([row('user', 'q'), row('error', NOTICE, { meta: { kind: 'seat_moved' } }), row('error', ALL_LIMITED), row('assistant', 'a')])
    expect(shape(items)).toEqual(['user:q', `error:${ALL_LIMITED}`, 'assistant:a'])
  })

  it('a notice between two actions does not split the turn', () => {
    const items = buildTimeline([
      row('user', 'go'),
      tool('Read card #1', 'get_objective'),
      row('error', NOTICE, { meta: { kind: 'seat_moved' } }),
      tool('Posted an update', 'post_update'),
      row('assistant', 'Done.'),
    ])
    expect(shape(items)).toEqual(['user:go', 'actions(Read card #1|Posted an update)', 'assistant:Done.'])
  })
})

describe('tool actions of one turn fold into one row (obj 904930)', () => {
  it('five actions become one item, in order, between the question and the answer', () => {
    const items = buildTimeline([
      row('user', 'file it'),
      tool('Created card #12', 'create_objective', { ok: true, objective_id: 12 }),
      tool('Restarted card #9', 'restart_objective'),
      tool('Posted an update', 'post_update'),
      tool('Saved journal', 'write_journal'),
      tool('Follow-up scheduled', 'schedule_followup', { ok: true, followup_id: 3 }),
      row('assistant', 'All filed.'),
    ])
    expect(shape(items)).toEqual([
      'user:file it',
      'actions(Created card #12|Restarted card #9|Posted an update|Saved journal|Follow-up scheduled)',
      'assistant:All filed.',
    ])
  })

  it('each turn gets its own row; a lone action is left as it is', () => {
    const items = buildTimeline([
      row('user', 'one'),
      tool('Read card #1', 'get_objective'),
      row('assistant', 'A1'),
      row('user', 'two'),
      tool('Read card #2', 'get_objective'),
      tool('Read card #3', 'get_objective'),
      row('assistant', 'A2'),
    ])
    expect(shape(items)).toEqual(['user:one', 'tool:Read card #1', 'assistant:A1', 'user:two', 'actions(Read card #2|Read card #3)', 'assistant:A2'])
  })

  it('a failed action is folded with its turn so the row can count it', () => {
    const items = buildTimeline([
      row('user', 'go'),
      tool('Read card #1', 'get_objective'),
      tool('Tool failed: card #99 does not exist', 'get_objective', { ok: false }),
      row('assistant', 'One failed.'),
    ])
    const actions = items.find(it => it.kind === 'actions')
    expect(actions?.kind === 'actions' && actions.messages.map(m => m.meta?.ok)).toEqual([true, false])
  })

  it('a provider error in the middle of a turn is never folded', () => {
    const items = buildTimeline([
      row('user', 'go'),
      tool('Read card #1', 'get_objective'),
      tool('Posted an update', 'post_update'),
      row('error', 'The AI provider failed: timeout'),
    ])
    expect(shape(items)).toEqual(['user:go', 'actions(Read card #1|Posted an update)', 'error:The AI provider failed: timeout'])
  })

  it('rows the person acts on are never folded', () => {
    const rich: ChatMessage[] = [
      tool('Draft saved', 'email_draft', { ok: true, draft_id: 4 }),
      tool('Asked for a decision', 'raise_decision', { ok: true, decision_id: 7 }),
      tool('Proposed a breakdown', 'propose_outcome', { ok: true, outcome_proposal_id: 2 }),
      tool('Revised the breakdown', 'propose_outcome', { ok: true, outcome_proposal_revised_id: 2 }),
      tool('Branding preview', 'branding_from_website', { ok: true, branding_proposal_id: 'b1' }),
      tool('Asked for a secret', 'request_secret', { ok: true, secret_request_id: 5 }),
      tool('Secret saved', 'request_secret', { ok: true, kind: 'secret_saved', secret_request_id: 5 }),
      tool('Attached an image', 'attach_image', { ok: true }, { images: [{ id: 1, name: 'a.png', media_type: 'image/png', size: 10, url: '/x' }] }),
      tool('Started loop L-12: Ship the fixes', 'start_loop'),
      tool('Card wake: card #5 needs Dev', 'card_wake', { ok: true, kind: 'card_wake' }),
    ]
    for (const m of rich) expect(isFoldableAction(m), m.content).toBe(false)

    const items = foldToolActions([
      { kind: 'message', m: row('user', 'go') },
      { kind: 'message', m: tool('Read card #1', 'get_objective') },
      ...rich.map(m => ({ kind: 'message' as const, m })),
      { kind: 'message', m: tool('Posted an update', 'post_update') },
      { kind: 'message', m: row('assistant', 'Done.') },
    ])
    // The two plain actions are one row; every rich row is still its own item.
    expect(items.filter(it => it.kind === 'actions')).toHaveLength(1)
    const loose = items.flatMap(it => (it.kind === 'message' ? [it.m] : []))
    for (const m of rich) expect(loose, m.content).toContain(m)
  })

  it('an action row is never a user, assistant or error row', () => {
    expect(isFoldableAction(row('user', 'x'))).toBe(false)
    expect(isFoldableAction(row('assistant', 'x'))).toBe(false)
    expect(isFoldableAction(row('error', 'x'))).toBe(false)
  })
})

describe('a saved file line has a plain label (obj 904930)', () => {
  it('names the well-known files, and calls the rest a note', async () => {
    const { savedDocLabel } = await import('./chat-feed-model')
    const saved = (content: string, meta: ChatMessage['meta'] = { ok: true }, tool_name = 'write_doc') => savedDocLabel(tool(content, tool_name, meta))
    expect(saved('Saved workspaces/operationkit/bots/operation-kit-dev/journal.md')).toEqual({ label: 'Saved journal', path: 'workspaces/operationkit/bots/operation-kit-dev/journal.md' })
    expect(saved('Saved business/profile.md')?.label).toBe('Saved profile')
    expect(saved('Saved business/automation-ideas.md')?.label).toBe('Saved automation ideas')
    expect(saved('Saved workspaces/acme/decisions/2026-12-22-x.md')?.label).toBe('Saved a decision note')
    expect(saved('Saved workspaces/acme/notes/call.md (1 value(s) redacted)')?.label).toBe('Saved a note (1 value(s) redacted)')
    // Not a save line, another tool, or a failed save: left exactly as written.
    expect(saved('Read card #12')).toBeNull()
    expect(saved('Saved journal')).toBeNull()
    expect(saved('Saved business/profile.md', { ok: true }, 'file_answer')).toBeNull()
    expect(saved('Saved business/profile.md', { ok: false })).toBeNull()
  })
})

describe('a reply still being made keeps its actions in view (obj 904930)', () => {
  it('the last turn is not folded while the agent is working, and folds once it has answered', () => {
    const rows = [
      row('user', 'first'), tool('Read card #1', 'get_objective'), tool('Read card #2', 'get_objective'), row('assistant', 'Done.'),
      row('user', 'second'), tool('Read card #3', 'get_objective'), tool('Read card #4', 'get_objective'),
    ]
    expect(shape(buildTimeline(rows, [], [], { working: true }))).toEqual([
      'user:first', 'actions(Read card #1|Read card #2)', 'assistant:Done.',
      'user:second', 'tool:Read card #3', 'tool:Read card #4',
    ])
    expect(shape(buildTimeline([...rows, row('assistant', 'Both read.')], [], [], { working: false }))).toEqual([
      'user:first', 'actions(Read card #1|Read card #2)', 'assistant:Done.',
      'user:second', 'actions(Read card #3|Read card #4)', 'assistant:Both read.',
    ])
  })
})
