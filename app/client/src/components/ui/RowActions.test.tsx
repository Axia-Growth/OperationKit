// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RowActions } from './RowActions'
import { byRole, cleanup, click, press, render } from '../../test/render'

/* ui/RowActions (obj 904935): the "..." trigger says what it opens — as its
   accessible name and as a tooltip — and still opens and closes its menu. */

afterEach(cleanup)

const trigger = () => document.querySelector('button[aria-haspopup="menu"]') as HTMLElement

describe('ui/RowActions', () => {
  it('the "..." button is named and has a tooltip with the same words', async () => {
    await render(<RowActions label="More actions for this card" actions={[{ label: 'Edit', onSelect: () => {} }]} />)
    expect(trigger().getAttribute('aria-label')).toBe('More actions for this card')
    expect(trigger().getAttribute('title')).toBeNull()
    expect(trigger().querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    const tip = document.querySelector('[role="tooltip"]') as HTMLElement
    expect(tip.textContent).toBe('More actions for this card')
  })

  it('still opens its menu, runs an action, and closes on Escape', async () => {
    const onEdit = vi.fn()
    await render(<RowActions label="More actions for this card" actions={[{ label: 'Edit', onSelect: onEdit }, { label: 'Delete', onSelect: () => {}, danger: true }]} />)
    await click(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(byRole(document, 'menuitem').map(i => i.textContent?.trim())).toEqual(['Edit', 'Delete'])
    await press('Escape')
    await vi.waitFor(() => expect(trigger().getAttribute('aria-expanded')).toBe('false'))
    await click(trigger())
    await click(byRole(document, 'menuitem')[0])
    expect(onEdit).toHaveBeenCalledTimes(1)
  })
})
