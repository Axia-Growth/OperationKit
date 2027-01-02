// @vitest-environment jsdom
/**
 * obj 905390 — the decision note has the chat message limit (8000 characters).
 * The form shows the counter against that limit, and a note over it is refused
 * on the form with a plain message naming the limit (the API refuses it too).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DECISION_LIMITS } from '@operationkit/shared'
import { cleanup, click, render } from '../../test/render'
import { DecisionCard, type DecisionOption } from './Decision'

const OPTIONS: DecisionOption[] = [
  { key: 'A', label: 'Send today', pros: ['Fast'], cons: ['No review'] },
  { key: 'B', label: 'Hold a day', pros: ['Review'], cons: ['Slower'] },
] as DecisionOption[]

function card(note: string, onDecide = vi.fn()) {
  return (
    <DecisionCard
      question="Send the batch today?"
      needs="A yes or no."
      options={OPTIONS}
      recommended="A"
      selected="A"
      onSelect={() => undefined}
      note={note}
      onNoteChange={() => undefined}
      onDecide={onDecide}
    />
  )
}

const button = (c: HTMLElement, label: string) =>
  [...c.querySelectorAll('button')].find(b => b.textContent?.includes(label)) as HTMLButtonElement

afterEach(cleanup)

describe('decision note counter and limit', () => {
  it('shows the counter against the 8,000 limit, tied to the note box', async () => {
    expect(DECISION_LIMITS.noteMax).toBe(8000)
    const { container, rerender } = await render(card(''))
    const count = container.querySelector('[data-testid="decision-note-count"]')!
    expect(count.textContent).toBe('0 / 8,000')
    expect(container.querySelector('textarea')!.getAttribute('aria-describedby')).toBe(count.id)
    await rerender(card('x'.repeat(1234)))
    expect(container.querySelector('[data-testid="decision-note-count"]')!.textContent).toBe('1,234 / 8,000')
  })

  it('a note of exactly 8000 characters can be sent', async () => {
    const onDecide = vi.fn()
    const note = 'x'.repeat(8000)
    const { container } = await render(card(note, onDecide))
    expect(container.querySelector('[data-testid="decision-note-count"]')!.textContent).toBe('8,000 / 8,000')
    expect(container.querySelector('[data-testid="decision-note-too-long"]')).toBeNull()
    await click(button(container, 'Approve recommended'))
    expect(onDecide).toHaveBeenCalledWith('A', note)
  })

  it('a note of 8001 characters is refused on the form with a plain message naming the limit', async () => {
    const onDecide = vi.fn()
    const { container } = await render(card('x'.repeat(8001), onDecide))
    expect(container.querySelector('[data-testid="decision-note-count"]')!.textContent).toBe('8,001 / 8,000')
    const alert = container.querySelector('[data-testid="decision-note-too-long"]')!
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toBe('Your note is too long: 8,001 characters. The limit is 8,000 characters (8000). Shorten it and send again.')
    expect(container.querySelector('textarea')!.getAttribute('aria-invalid')).toBe('true')
    expect(button(container, 'Approve recommended').disabled).toBe(true)
    expect(button(container, 'Choose the other option').disabled).toBe(true)
    await click(button(container, 'Approve recommended'))
    expect(onDecide).not.toHaveBeenCalled()
  })
})
