// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '../test/render'
import { PreviewComponents, clayStyle } from './PreviewComponents'
import { COMPONENTS_PREVIEW_ROUTE } from '../lib/routes'

afterEach(cleanup)

describe('components preview (obj 902310)', () => {
  it('lives at /preview/components', () => {
    expect(COMPONENTS_PREVIEW_ROUTE).toBe('/preview/components')
  })

  it('draws the whole gallery in light, dark, Clay and Clay dark, each in its own theme scope', async () => {
    const { container } = await render(<PreviewComponents />)
    const scope = (k: string) => container.querySelector<HTMLElement>(`[data-testid="components-${k}"]`)!
    expect(scope('light').className).toContain('theme-scope-light')
    expect(scope('dark').className).toContain('theme-scope-dark')
    expect(scope('clay').className).toContain('brand-scope')
    expect(scope('clay-dark').className).toMatch(/theme-scope-dark.*brand-scope|brand-scope.*theme-scope-dark/)
    expect(scope('clay').style.getPropertyValue('--accent-solid')).toBe('#C8643F')
    expect(scope('light').style.getPropertyValue('--accent-solid')).toBe('')
    for (const k of ['light', 'dark', 'clay', 'clay-dark']) {
      const text = scope(k).textContent!
      for (const title of ['Logo', 'Icons', 'Avatar', 'Status chip', 'Button', 'Input', 'Tab', 'Composer', 'Chat message', 'Decision item and decision card', 'Board card', 'Goal feed item', 'Timeline rows', 'Table row', 'Card drawer', 'Confirm modal', 'Empty state', 'Toast']) {
        expect(text, `${k}: ${title}`).toContain(title)
      }
      expect(scope(k).querySelectorAll('[data-testid="loop-summary"]').length).toBe(4)
    }
  })

  it('the Clay accent keeps white text on its buttons', () => {
    expect(clayStyle()).toMatchObject({ '--accent-solid': '#C8643F', '--accent-on-solid': '#FFFFFF' })
  })
})
