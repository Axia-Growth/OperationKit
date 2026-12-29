// @vitest-environment jsdom
/**
 * obj 901764 — the proposed breakdown a bot's propose_outcome call leaves in the
 * chat. Before work starts the person SEES the outcome card, its "done when",
 * its acceptance criteria, any parts and the standing rules, and can EDIT every
 * line. Approve sends their edited version; nothing is filed before that. A
 * missing definition of done blocks Approve with the gap named. A look-alike
 * card turns Approve into "File anyway and start".
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { cleanup, click, render } from '../../test/render'
import type { OutcomeProposalView } from './OutcomeProposal'

const { apiMock, ApiErrorRef } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
  ApiErrorRef: { current: null as unknown as new (status: number, body: unknown, message: string) => Error },
}))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  ApiErrorRef.current = actual.ApiError as never
  return { ...actual, api: apiMock }
})

const { ChatOutcomeProposal } = await import('./OutcomeProposal')

function view(over: Partial<OutcomeProposalView> = {}): OutcomeProposalView {
  return {
    id: 7,
    status: 'pending',
    workspace: 'growth',
    agent_slug: 'operator',
    proposal: {
      outcome: 'A contact form that emails sales, and screenshots on every PR.',
      card: {
        title: 'Contact form emails sales',
        brief: 'Add a contact form to the site.',
        done_when: 'A submission on the preview reaches the sales inbox.',
        criteria: [{ id: 'fields', criterion: 'The form shows name, email and message', type: 'visual', method: 'browser' }],
        stop_conditions: [],
      },
      children: [],
      suggested_rules: [{ text: 'Before-and-after screenshots in the PR', applies_to: 'pr', why: 'Reviewers judge UI changes from screenshots.', revisit: '', save: true }],
      skip_rule_ids: [],
    },
    card_id: null,
    child_ids: [],
    start_note: null,
    cards: [],
    rules: [{ id: 3, workspace: 'growth', text: 'Link the card in every PR', applies_to: 'pr', created_by: 1, created_at: '2026-11-20' }],
    can_edit: true,
    ...over,
  }
}

/** Type into a controlled input the way a browser does. */
async function typeInto(el: Element | null, value: string) {
  if (!el) throw new Error('typeInto: no element')
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const button = (root: ParentNode, text: string | RegExp) =>
  Array.from(root.querySelectorAll('button')).find(b => (typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? ''))) ?? null

async function mount(v = view()) {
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

describe('OutcomeProposal panel', () => {
  it('shows the outcome, the done-bar, the criteria and the standing rules before anything is filed', async () => {
    const r = await mount()
    expect(apiMock.get).toHaveBeenCalledWith('/agent-chat/outcome-proposals/7')
    const panel = r.container.querySelector('[data-testid="outcome-proposal"]')!
    expect(panel.getAttribute('data-status')).toBe('pending')
    expect(panel.textContent).toContain('Waiting for your approval')
    expect(panel.textContent).toContain('A contact form that emails sales')
    expect((panel.querySelector('[aria-label="Outcome card title"]') as HTMLInputElement).value).toBe('Contact form emails sales')
    expect((panel.querySelector('[aria-label="Outcome card done when"]') as HTMLInputElement).value).toMatch(/sales inbox/)
    expect((panel.querySelector('[aria-label="Outcome card criterion 1"]') as HTMLInputElement).value).toMatch(/name, email and message/)
    expect(panel.textContent).toContain('Link the card in every PR')
    expect(panel.textContent).toContain('save as a standing rule')
    expect(panel.textContent).toContain('Nothing is filed until you approve')
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('approve sends the person\'s edits, including an added part and an unticked rule', async () => {
    const r = await mount()
    await typeInto(r.container.querySelector('[aria-label="Outcome card title"]'), 'Website contact form emails sales')
    await click(button(r.container, 'Add a part'))
    await typeInto(r.container.querySelector('[aria-label="Part 1 title"]'), 'Email delivery')
    await typeInto(r.container.querySelector('[aria-label="Part 1 brief"]'), 'Send each submission to sales.')
    await typeInto(r.container.querySelector('[aria-label="Part 1 done when"]'), 'One email per submission.')
    await typeInto(r.container.querySelector('[aria-label="Part 1 criterion 1"]'), 'A test submission arrives in the sales inbox')
    // Skip the saved rule for these cards.
    const ruleBox = Array.from(r.container.querySelectorAll('label')).find(l => l.textContent?.includes('Link the card'))!.querySelector('input')!
    await click(ruleBox)
    apiMock.post.mockResolvedValue(view({ status: 'approved', card_id: 40, child_ids: [41], cards: [{ id: 40, title: 'Website contact form emails sales', status: 'working' }, { id: 41, title: 'Email delivery', status: 'queue' }], start_note: 'Card #40 started.', can_edit: false }))
    await click(button(r.container, 'Approve and start'))
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    const [path, body] = apiMock.post.mock.calls[0]
    expect(path).toBe('/agent-chat/outcome-proposals/7/approve')
    expect(body.proposal.card.title).toBe('Website contact form emails sales')
    expect(body.proposal.children).toHaveLength(1)
    expect(body.proposal.children[0].criteria[0].criterion).toBe('A test submission arrives in the sales inbox')
    expect(body.proposal.skip_rule_ids).toEqual([3])
    expect(body.file_anyway).toBeUndefined()
    const filed = r.container.querySelector('[data-testid="outcome-proposal-filed"]')!
    expect(filed.textContent).toContain('#40')
    expect(filed.textContent).toContain('Card #40 started.')
    expect(button(r.container, 'Approve and start')).toBeNull()
  })

  it('each rule shows who wrote it, why and when it ends; ended rules sit apart; a person can renew (obj 904956)', async () => {
    const bot = { id: 8, workspace: 'growth', text: 'Retry flaky deploys once', applies_to: 'all' as const, created_by: null, created_at: '2026-12-01', why: 'The registry times out.', author: 'system' as const, ends_at: '2026-12-31T09:00:00.000Z', ended: false }
    const ended = { ...bot, id: 9, text: 'Skip the smoke test on small changes', why: 'It was slow once.', ends_at: '2026-11-30T09:00:00.000Z', ended: true }
    const person = { id: 3, workspace: 'growth', text: 'Link the card in every PR', applies_to: 'pr' as const, created_by: 1, created_at: '2026-11-20', why: 'Reviewers start from the card.', author: 'person' as const, author_name: 'operator', ends_at: null, ended: false }
    const r = await mount(view({ rules: [person, bot], ended_rules: [ended], can_renew: true }))
    const text = r.container.textContent ?? ''
    expect(text).toContain('Written by operator · Why: Reviewers start from the card. · Does not end')
    expect(text).toContain('Written by a bot or the system · Why: The registry times out. · Ends 2026-12-31')
    const apart = r.container.querySelector('[data-testid="outcome-ended-rules"]')!
    expect(apart.textContent).toContain('Ended rules (no longer applied)')
    expect(apart.textContent).toContain('Skip the smoke test on small changes')
    expect(apart.textContent).toContain('Ended 2026-11-30')
    // An ended rule cannot be ticked onto these cards; a person's rule has no Renew.
    expect(apart.querySelector('input')).toBeNull()
    expect(r.container.querySelector('[aria-label="Renew rule: Link the card in every PR"]')).toBeNull()
    apiMock.post.mockResolvedValue({ ok: true })
    await click(r.container.querySelector('[aria-label="Renew rule: Skip the smoke test on small changes"]'))
    expect(apiMock.post).toHaveBeenCalledWith('/agent-chat/outcome-rules/9/renew')
  })

  it('without a signed-in person there is no Renew control (obj 904956)', async () => {
    const bot = { id: 8, workspace: 'growth', text: 'Retry flaky deploys once', applies_to: 'all' as const, created_by: null, created_at: '2026-12-01', why: 'The registry times out.', author: 'system' as const, ends_at: '2026-12-31T09:00:00.000Z', ended: false }
    const r = await mount(view({ rules: [bot], can_renew: false }))
    expect(r.container.querySelector('[aria-label^="Renew rule"]')).toBeNull()
  })

  it('a standing rule to save needs its why: an empty why blocks Approve; the why and revisit are sent (obj 902361)', async () => {
    const r = await mount()
    expect(r.container.textContent).toContain('No reason recorded') // the saved rule from before rules carried one
    const why = r.container.querySelector('[aria-label="Why rule 1"]') as HTMLInputElement
    expect(why.value).toBe('Reviewers judge UI changes from screenshots.')
    await typeInto(why, '')
    expect((button(r.container, 'Approve and start') as HTMLButtonElement).disabled).toBe(true)
    expect(r.container.querySelector('[aria-label="Needs fixing before approval"]')!.textContent).toMatch(/needs a why/)
    await typeInto(r.container.querySelector('[aria-label="Why rule 1"]'), 'Clients sign off from screenshots.')
    await typeInto(r.container.querySelector('[aria-label="Revisit rule 1"]'), '2027-01-31')
    apiMock.post.mockResolvedValue(view({ status: 'approved', card_id: 40, cards: [{ id: 40, title: 'Contact form emails sales', status: 'working' }], can_edit: false }))
    await click(button(r.container, 'Approve and start'))
    const [, body] = apiMock.post.mock.calls[0]
    expect(body.proposal.suggested_rules[0]).toMatchObject({ why: 'Clients sign off from screenshots.', revisit: '2027-01-31', save: true })
  })

  it('a missing definition of done blocks Approve and names the gap', async () => {
    const r = await mount()
    await typeInto(r.container.querySelector('[aria-label="Outcome card done when"]'), '')
    const approve = button(r.container, 'Approve and start') as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    expect(r.container.querySelector('[aria-label="Needs fixing before approval"]')!.textContent).toMatch(/done when/)
  })

  it('a look-alike open card turns Approve into "File anyway and start"', async () => {
    const r = await mount()
    const Err = ApiErrorRef.current
    apiMock.post.mockRejectedValueOnce(new Err(409, { code: 'duplicate', duplicate: { id: 12, title: 'Contact form' } }, 'An open card looks like the same work: #12'))
    await click(button(r.container, 'Approve and start'))
    expect(r.container.querySelector('[role="alert"]')!.textContent).toContain('#12')
    apiMock.post.mockResolvedValueOnce(view({ status: 'approved', card_id: 50, cards: [{ id: 50, title: 'Contact form emails sales', status: 'working' }], can_edit: false }))
    await click(button(r.container, 'File anyway and start'))
    expect(apiMock.post.mock.calls[1][1].file_anyway).toBe(true)
  })

  /* obj 904929: the person reads what they approve without opening anything. */
  const SECTIONS = ['done-when', 'criteria', 'stop-conditions']
  const sectionsOf = (root: ParentNode | null) => Array.from(root?.querySelectorAll('[data-section]') ?? []).map(el => el.getAttribute('data-section'))
  function split(): OutcomeProposalView {
    const v = view()
    v.proposal.card.stop_conditions = ['Sending needs a paid plan']
    v.proposal.children = [
      { title: 'Email delivery', brief: 'Send it.', done_when: 'One email per submission.', criteria: [{ id: 'one', criterion: 'Exactly one email', type: 'functional', method: 'api' }], stop_conditions: ['No email provider is set up'] },
      { title: 'Thank-you page', brief: 'Show it.', done_when: 'The visitor lands on it.', criteria: [{ id: 'page', criterion: 'The page loads', type: 'visual', method: 'browser' }, { id: 'copy', criterion: 'It says thank you', type: 'visual', method: 'browser' }], stop_conditions: ['The site cannot add a page', 'No copy is agreed'] },
    ]
    return v
  }
  const val = (root: ParentNode, label: string) => (root.querySelector(`[aria-label="${label}"]`) as HTMLTextAreaElement | null)?.value

  it('the outcome card shows Done when, the criteria and the stop conditions open by default', async () => {
    const r = await mount(split())
    const outcome = r.container.querySelector('[data-testid="card-details"]')!
    expect(sectionsOf(outcome)).toEqual(SECTIONS)
    expect(outcome.textContent).toContain('Done when')
    expect(outcome.textContent).toContain('Acceptance criteria')
    expect(outcome.textContent).toContain('Stop and report if')
    expect(val(r.container, 'Outcome card done when')).toMatch(/sales inbox/)
    expect(val(r.container, 'Outcome card criterion 1')).toMatch(/name, email and message/)
    expect(val(r.container, 'Outcome card stop conditions')).toBe('Sending needs a paid plan')
    expect(button(r.container, 'Hide details')!.getAttribute('aria-expanded')).toBe('true')
  })

  it('every part shows Done when, the criteria and the stop conditions open by default', async () => {
    const r = await mount(split())
    expect(r.container.textContent).toContain('Split into 2 parts that run in parallel')
    for (const n of [1, 2]) {
      const part = r.container.querySelector(`[data-testid="outcome-part-${n}"]`)!
      expect(sectionsOf(part)).toEqual(SECTIONS)
      expect(button(part, `Hide part ${n}`)!.getAttribute('aria-expanded')).toBe('true')
    }
    expect(val(r.container, 'Part 1 done when')).toBe('One email per submission.')
    expect(val(r.container, 'Part 1 criterion 1')).toBe('Exactly one email')
    expect(val(r.container, 'Part 1 stop conditions')).toBe('No email provider is set up')
    expect(val(r.container, 'Part 2 done when')).toBe('The visitor lands on it.')
    expect(val(r.container, 'Part 2 criterion 2')).toBe('It says thank you')
    expect(val(r.container, 'Part 2 stop conditions')).toBe('The site cannot add a page\nNo copy is agreed')
  })

  it('the outcome card\'s three sections can be collapsed to one line and opened again, keeping an edit', async () => {
    const r = await mount(split())
    await typeInto(r.container.querySelector('[aria-label="Outcome card done when"]'), 'Sales gets the email.')
    await click(button(r.container, 'Hide details'))
    expect(val(r.container, 'Outcome card done when')).toBeUndefined()
    expect(r.container.querySelector('[aria-label="Outcome card criterion 1"]')).toBeNull()
    expect(r.container.querySelector('[aria-label="Outcome card stop conditions"]')).toBeNull()
    expect(r.container.querySelector('[data-testid="outcome-card-folded"]')!.textContent).toBe('Done when: Sales gets the email. · 1 criterion · 1 stop condition')
    // Folding the outcome card leaves the parts open.
    expect(sectionsOf(r.container.querySelector('[data-testid="outcome-part-1"]'))).toEqual(SECTIONS)
    const show = button(r.container, 'Show details')!
    expect(show.getAttribute('aria-expanded')).toBe('false')
    await click(show)
    expect(val(r.container, 'Outcome card done when')).toBe('Sales gets the email.')
    expect(sectionsOf(r.container.querySelector('[data-testid="card-details"]'))).toEqual(SECTIONS)
  })

  it('a part can be collapsed to one line and opened again; removing a part keeps the others as they were', async () => {
    const r = await mount(split())
    await click(button(r.container, 'Hide part 2'))
    const part2 = r.container.querySelector('[data-testid="outcome-part-2"]')!
    expect(sectionsOf(part2)).toEqual([])
    expect(r.container.querySelector('[aria-label="Part 2 title"]')).toBeNull()
    expect(part2.textContent).toContain('Thank-you page')
    expect(part2.textContent).toContain('Done when: The visitor lands on it. · 2 criteria · 2 stop conditions')
    expect(button(part2, 'Edit part 2')!.getAttribute('aria-expanded')).toBe('false')
    // Part 1 is untouched.
    expect(sectionsOf(r.container.querySelector('[data-testid="outcome-part-1"]'))).toEqual(SECTIONS)
    // The folded part moves up when part 1 goes, and stays folded.
    await click(button(r.container, 'Remove part 1'))
    const moved = r.container.querySelector('[data-testid="outcome-part-1"]')!
    expect(moved.textContent).toContain('Thank-you page')
    expect(sectionsOf(moved)).toEqual([])
    await click(button(r.container, 'Edit part 1'))
    expect(sectionsOf(r.container.querySelector('[data-testid="outcome-part-1"]'))).toEqual(SECTIONS)
    expect(val(r.container, 'Part 1 title')).toBe('Thank-you page')
  })

  it('a read-only view (approved, or someone else\'s) also opens the three sections, and they still collapse', async () => {
    const v = split()
    const r = await mount({ ...v, status: 'approved', can_edit: false, card_id: 40, cards: [{ id: 40, title: 'Contact form emails sales', status: 'working' }] })
    expect(sectionsOf(r.container.querySelector('[data-testid="card-details"]'))).toEqual(SECTIONS)
    const part = r.container.querySelector('[data-testid="outcome-part-2"]')!
    expect(sectionsOf(part)).toEqual(SECTIONS)
    expect(part.textContent).toContain('The visitor lands on it.')
    expect(part.textContent).toContain('It says thank you')
    expect(part.textContent).toContain('No copy is agreed')
    expect(r.container.querySelector('textarea')).toBeNull()
    await click(button(r.container, 'Hide part 2'))
    expect(sectionsOf(r.container.querySelector('[data-testid="outcome-part-2"]'))).toEqual([])
    expect(button(r.container, 'Show part 2')).not.toBeNull()
  })

  it('collapsing changes nothing about what Approve files: the same proposal is sent open or folded', async () => {
    const approved = () => view({ status: 'approved', card_id: 40, child_ids: [41, 42], cards: [{ id: 40, title: 'Contact form emails sales', status: 'working' }], can_edit: false })
    const open = await mount(split())
    apiMock.post.mockResolvedValue(approved())
    await click(button(open.container, 'Approve and start'))
    const [openPath, openBody] = apiMock.post.mock.calls[0]
    await cleanup()

    apiMock.post.mockReset()
    const folded = await mount(split())
    await click(button(folded.container, 'Hide details'))
    await click(button(folded.container, 'Hide part 1'))
    await click(button(folded.container, 'Hide part 2'))
    apiMock.post.mockResolvedValue(approved())
    await click(button(folded.container, 'Approve and start'))
    const [foldedPath, foldedBody] = apiMock.post.mock.calls[0]
    expect(foldedPath).toBe(openPath)
    expect(foldedPath).toBe('/agent-chat/outcome-proposals/7/approve')
    expect(foldedBody).toEqual(openBody)
    expect(foldedBody.proposal.children.map((c: { stop_conditions: string[] }) => c.stop_conditions)).toEqual([['No email provider is set up'], ['The site cannot add a page', 'No copy is agreed']])
    expect(foldedBody.proposal.card.stop_conditions).toEqual(['Sending needs a paid plan'])
  })

  it('a one-line field stays one line: a pasted line break becomes a space', async () => {
    const r = await mount()
    await typeInto(r.container.querySelector('[aria-label="Outcome card done when"]'), 'Sales gets\nthe email.')
    expect(val(r.container, 'Outcome card done when')).toBe('Sales gets the email.')
    await typeInto(r.container.querySelector('[aria-label="Outcome card stop conditions"]'), 'No provider\nNo inbox')
    expect(val(r.container, 'Outcome card stop conditions')).toBe('No provider\nNo inbox')
  })

  it('an approved or someone-else view is read-only', async () => {
    const r = await mount(view({ status: 'approved', can_edit: false, card_id: 40, cards: [{ id: 40, title: 'Contact form emails sales', status: 'working' }] }))
    expect(r.container.querySelector('input[aria-label="Outcome card title"]')).toBeNull()
    expect(button(r.container, 'Approve and start')).toBeNull()
    expect(r.container.textContent).toContain('Approved')
  })
})
