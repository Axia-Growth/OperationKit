// @vitest-environment jsdom
/**
 * obj 904926 — a clear, specific request is filed and started from the person's
 * first message, with no approval click. The chat then shows the SAME breakdown
 * as information (title, brief, done when, criteria, stop conditions, the filed
 * cards with links) with two controls: Edit, which saves the change to the
 * filed cards, and Stop, which cancels the cards that are still open. A vague
 * request keeps "Approve and start"; a breakdown the person approved by click
 * shows neither Edit nor Stop.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { cleanup, click, render } from '../../test/render'
import type { OutcomeProposalView } from './OutcomeProposal'

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, api: apiMock }
})

const { ChatOutcomeProposal } = await import('./OutcomeProposal')

function filedView(over: Partial<OutcomeProposalView> = {}): OutcomeProposalView {
  return {
    id: 9,
    status: 'approved',
    start_mode: 'file_and_start',
    workspace: 'growth',
    agent_slug: 'operator',
    proposal: {
      outcome: 'In operationkit, add a CSV export button to the Loops page. Done when one open PR has CI green.',
      card: {
        title: 'CSV export button on the Loops page',
        brief: 'Add an Export CSV button to the Loops page.',
        done_when: 'One open PR with CI green; the button downloads the open loops.',
        criteria: [{ id: 'button', criterion: 'The Loops page shows an Export CSV button', type: 'visual', method: 'browser' }],
        stop_conditions: ['It needs a database migration'],
      },
      children: [],
      suggested_rules: [],
      skip_rule_ids: [],
    },
    card_id: 50,
    child_ids: [],
    start_note: 'Card #50 started.',
    cards: [{ id: 50, title: 'CSV export button on the Loops page', status: 'working' }],
    rules: [],
    can_edit: false,
    can_reply: false,
    edited: null,
    stopped: null,
    can_change_filed: true,
    can_stop: true,
    ...over,
  }
}

async function typeInto(el: Element | null, value: string) {
  if (!el) throw new Error('typeInto: no element')
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const button = (root: ParentNode, text: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === text) ?? null

async function mount(v: OutcomeProposalView) {
  apiMock.get.mockResolvedValue(v)
  const r = await render(<ChatOutcomeProposal id={v.id} />)
  await act(async () => { await Promise.resolve() })
  return r
}

beforeEach(() => {
  apiMock.get.mockReset()
  apiMock.post.mockReset()
  apiMock.put.mockReset()
})
afterEach(async () => {
  await cleanup()
})

describe('OutcomeProposal panel after file-and-start', () => {
  it('shows the filed breakdown as information, with the card link, Edit and Stop, and no approval step', async () => {
    const r = await mount(filedView())
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.getAttribute('data-start-mode')).toBe('file_and_start')
    expect(panel.getAttribute('aria-label')).toBe('Work started')
    expect(panel.textContent).toContain('Filed and started')
    expect(panel.textContent).toContain('filed without an approval step')
    // The same breakdown, read-only: title, brief, done when, criteria, stop conditions.
    expect(panel.textContent).toContain('CSV export button on the Loops page')
    expect(panel.textContent).toContain('Add an Export CSV button to the Loops page.')
    expect(panel.textContent).toContain('One open PR with CI green; the button downloads the open loops.')
    expect(panel.textContent).toContain('The Loops page shows an Export CSV button')
    expect(panel.textContent).toContain('It needs a database migration')
    expect(panel.querySelector('[aria-label="Outcome card title"]')).toBeNull()
    // The card number links to the card.
    const link = panel.querySelector('[data-testid="outcome-proposal-filed"] a')!
    expect(link.getAttribute('href')).toBe('/o/50')
    expect(link.textContent).toContain('#50')
    expect(panel.textContent).toContain('Card #50 started.')
    expect(button(panel, 'Edit')).not.toBeNull()
    expect(button(panel, 'Stop')).not.toBeNull()
    expect(button(panel, 'Approve and start')).toBeNull()
    expect(button(panel, 'Discard')).toBeNull()
    expect(panel.textContent).not.toContain('Nothing is filed until you approve')
  })

  it('Edit opens the fields and saves the change to the filed card', async () => {
    const r = await mount(filedView())
    await click(button(r.container, 'Edit'))
    const title = r.container.querySelector('[aria-label="Outcome card title"]') as HTMLInputElement
    expect(title.value).toBe('CSV export button on the Loops page')
    // Parts and standing rules were settled at filing: no structure controls here.
    expect(button(r.container, 'Add a part')).toBeNull()
    const save = button(r.container, 'Save changes to the card')!
    expect(save.disabled).toBe(true) // nothing changed yet
    await typeInto(title, 'CSV and JSON export on the Loops page')
    await typeInto(r.container.querySelector('[aria-label="Outcome card done when"]'), 'One open PR with CI green; both buttons work.')
    apiMock.put.mockResolvedValue(filedView({
      edited: { at: '2026-12-22 15:00:00', count: 1 },
      proposal: { ...filedView().proposal, card: { ...filedView().proposal.card, title: 'CSV and JSON export on the Loops page', done_when: 'One open PR with CI green; both buttons work.' } },
      cards: [{ id: 50, title: 'CSV and JSON export on the Loops page', status: 'working' }],
    }))
    await click(button(r.container, 'Save changes to the card'))
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    const [path, body] = apiMock.put.mock.calls[0]
    expect(path).toBe('/agent-chat/outcome-proposals/9/filed')
    expect(body.proposal.card.title).toBe('CSV and JSON export on the Loops page')
    expect(body.proposal.card.done_when).toBe('One open PR with CI green; both buttons work.')
    expect(apiMock.post).not.toHaveBeenCalled()
    // Back to the information view, marked as edited, showing the new title on the card link.
    expect(r.container.querySelector('[aria-label="Outcome card title"]')).toBeNull()
    expect(r.container.querySelector('[data-testid="outcome-proposal-edited"]')!.textContent).toBe('Edited by you')
    expect(r.container.querySelector('[data-testid="outcome-proposal-filed"]')!.textContent).toContain('CSV and JSON export on the Loops page')
  })

  it('an edit that leaves a gap cannot be saved, and Cancel puts the filed text back', async () => {
    const r = await mount(filedView())
    await click(button(r.container, 'Edit'))
    await typeInto(r.container.querySelector('[aria-label="Outcome card done when"]'), '')
    expect(button(r.container, 'Save changes to the card')!.disabled).toBe(true)
    expect(r.container.querySelector('[aria-label="Needs fixing before saving"]')!.textContent).toMatch(/done when/)
    await click(button(r.container, 'Cancel'))
    expect(apiMock.put).not.toHaveBeenCalled()
    expect(r.container.textContent).toContain('One open PR with CI green; the button downloads the open loops.')
  })

  it('Stop asks once, then cancels the started card and shows it stopped', async () => {
    const r = await mount(filedView())
    await click(button(r.container, 'Stop'))
    // One confirm step that names the card; nothing is sent yet.
    expect(r.container.textContent).toContain('Stop this work? It cancels #50.')
    expect(apiMock.post).not.toHaveBeenCalled()
    apiMock.post.mockResolvedValue(filedView({ stopped: { at: '2026-12-22 15:05:00' }, can_change_filed: false, can_stop: false, cards: [{ id: 50, title: 'CSV export button on the Loops page', status: 'cancelled' }] }))
    await click(button(r.container, 'Yes, stop it'))
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(apiMock.post.mock.calls[0][0]).toBe('/agent-chat/outcome-proposals/9/stop')
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.textContent).toContain('Stopped')
    expect(panel.textContent).toContain('You stopped this work')
    expect(panel.getAttribute('aria-label')).toBe('Work stopped')
    expect(panel.textContent).toContain('cancelled')
    expect(button(panel, 'Edit')).toBeNull()
    expect(button(panel, 'Stop')).toBeNull()
  })

  it('"Keep it running" backs out of Stop without sending anything', async () => {
    const r = await mount(filedView())
    await click(button(r.container, 'Stop'))
    await click(button(r.container, 'Keep it running'))
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(button(r.container, 'Edit')).not.toBeNull()
  })

  it('a card that was filed but could not start says so, and can still be edited or stopped', async () => {
    const r = await mount(filedView({ cards: [{ id: 50, title: 'CSV export button on the Loops page', status: 'queue' }], start_note: 'Card #50 is filed but did not start yet: it has no time limit.' }))
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.textContent).toContain('Filed, not started yet')
    expect(panel.getAttribute('aria-label')).toBe('Work filed')
    expect(panel.textContent).not.toContain('Filed and started')
    expect(panel.textContent).toContain('did not start yet: it has no time limit')
    expect(button(panel, 'Edit')).not.toBeNull()
    expect(button(panel, 'Stop')).not.toBeNull()
  })

  it('a "did not start yet" note is dropped once the card is running', async () => {
    const r = await mount(filedView({ start_note: 'Card #50 is filed but did not start yet: it has no time limit.' }))
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.textContent).toContain('Filed and started')
    expect(panel.textContent).not.toContain('did not start yet')
  })

  it('a vague request still waits: Approve and start, no Edit or Stop', async () => {
    const r = await mount(filedView({ status: 'pending', start_mode: null, card_id: null, cards: [], start_note: null, can_edit: true, can_change_filed: false, can_stop: false }))
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.getAttribute('data-start-mode')).toBe('approval')
    expect(panel.textContent).toContain('Waiting for your approval')
    expect(button(panel, 'Approve and start')).not.toBeNull()
    expect(button(panel, 'Edit')).toBeNull()
    expect(button(panel, 'Stop')).toBeNull()
    expect(panel.textContent).toContain('Nothing is filed until you approve')
  })

  it('a breakdown the person approved by click is unchanged: Approved, no Edit or Stop', async () => {
    const r = await mount(filedView({ start_mode: null, can_change_filed: false, can_stop: false }))
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.getAttribute('aria-label')).toBe('Proposed work')
    expect(panel.textContent).toContain('Approved')
    expect(panel.textContent).not.toContain('Filed and started')
    expect(r.container.querySelector('[data-testid="outcome-proposal-filed-actions"]')).toBeNull()
  })
})
