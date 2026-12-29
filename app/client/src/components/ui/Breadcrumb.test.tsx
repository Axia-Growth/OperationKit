// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Breadcrumb } from './Breadcrumb'
import { cleanup, click, render } from '../../test/render'

/* ui/Breadcrumb (obj 904935): a named trail of real links ending in the current page. */

afterEach(cleanup)

const ITEMS = [
  { label: 'Example Growth', href: '/w/your-org', testId: 'ws' },
  { label: 'Board', href: '/board', testId: 'board' },
  { label: 'Pricing page refresh', testId: 'card' },
]
const nav = () => document.querySelector('nav[aria-label="Breadcrumb"]') as HTMLElement

describe('ui/Breadcrumb', () => {
  it('is a named navigation landmark with an ordered list, one entry per step', async () => {
    await render(<Breadcrumb items={ITEMS} />)
    expect(nav()).not.toBeNull()
    const steps = Array.from(nav().querySelectorAll('ol > li'))
    expect(steps.map(li => li.textContent)).toEqual(['Example Growth', 'Board', 'Pricing page refresh'])
  })

  it('every step but the last is a real link; the last is the current page as plain text', async () => {
    await render(<Breadcrumb items={ITEMS} />)
    const links = Array.from(nav().querySelectorAll('a'))
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/w/your-org', '/board'])
    const current = nav().querySelector('[aria-current="page"]') as HTMLElement
    expect(current.textContent).toBe('Pricing page refresh')
    expect(current.tagName).toBe('SPAN')
    // The separators are decoration, not read out.
    for (const svg of nav().querySelectorAll('svg')) expect(svg.getAttribute('aria-hidden')).toBe('true')
  })

  it('a plain click goes through onNavigate (no page load); Cmd/Ctrl click is left to the browser', async () => {
    const onNavigate = vi.fn()
    await render(<Breadcrumb items={ITEMS} onNavigate={onNavigate} />)
    const board = nav().querySelector('[data-testid="board"] a') as HTMLAnchorElement
    await click(board)
    expect(onNavigate).toHaveBeenCalledWith('/board')
    onNavigate.mockClear()
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true })
    board.addEventListener('click', e => e.preventDefault(), { once: true }) // jsdom: do not try to navigate
    board.dispatchEvent(ev)
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it('renders nothing for an empty trail', async () => {
    await render(<Breadcrumb items={[]} />)
    expect(nav()).toBeNull()
  })
})
