/**
 * Header / sign-in brand mark (obj 900543): the install's uploaded logo when
 * set, the shipped default mark otherwise — never a hardcoded glyph.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { ReactNode } from 'react'

// No @testing-library in this repo: mount with createRoot + flushSync and
// poll for async effects (same pattern as hooks/useObjectives.test.tsx).
function mount(node: ReactNode): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  flushSync(() => root.render(node))
  return el
}
async function until(fn: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now()
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition')
    await new Promise(r => setTimeout(r, 10))
  }
}
import { BrandLogo, pickBrandMark, pickLogo } from './BrandLogo'
import { DEFAULT_BRANDING, invalidateBranding, type Branding } from '../hooks/useBranding'

const custom = (over: Partial<Branding>): Branding => ({ ...DEFAULT_BRANDING, ...over })

describe('pickBrandMark', () => {
  it('prefers the uploaded wordmark, and its dark variant on dark', () => {
    const b = custom({ wordmark_url: '/w.svg?v=1', wordmark_dark_url: '/wd.svg?v=1', icon_url: '/i.svg' })
    expect(pickBrandMark(b, 'light')).toEqual({ kind: 'wordmark', src: '/w.svg?v=1' })
    expect(pickBrandMark(b, 'dark')).toEqual({ kind: 'wordmark', src: '/wd.svg?v=1' })
  })
  it('falls back to the light wordmark on dark when no dark variant exists', () => {
    expect(pickBrandMark(custom({ wordmark_url: '/w.svg' }), 'dark')).toEqual({ kind: 'wordmark', src: '/w.svg' })
  })
  it('uses the icon when there is no wordmark, or when the slot is too small for one', () => {
    expect(pickBrandMark(custom({ icon_url: '/i.png' }), 'light')).toEqual({ kind: 'icon', src: '/i.png' })
    expect(pickBrandMark(custom({ wordmark_url: '/w.svg', icon_url: '/i.png' }), 'light', { allowWordmark: false }))
      .toEqual({ kind: 'icon', src: '/i.png' })
  })
  it('renders a monogram of the brand name — never a default mark — when nothing is uploaded', () => {
    expect(pickBrandMark(custom({ name: 'northwind Ops', white_label: true }), 'light')).toEqual({ kind: 'monogram', letter: 'N' })
  })
})

describe('pickLogo — the four logo orientations, chosen per theme (obj 902309)', () => {
  // The shipped Operation Kit kit, as /api/branding serves it on a default install.
  const kit = custom({
    icon_url: '/api/branding/icon?v=1', icon_dark_url: '/api/branding/icon-dark?v=1',
    wordmark_url: '/api/branding/wordmark?v=1', wordmark_dark_url: '/api/branding/wordmark-dark?v=1',
    stacked_url: '/api/branding/stacked?v=1', stacked_dark_url: '/api/branding/stacked-dark?v=1',
  })

  it('mark: the light-bg mark on light, the dark-bg mark on dark', () => {
    expect(pickLogo(kit, 'mark', 'light')).toEqual({ kind: 'icon', src: '/api/branding/icon?v=1' })
    expect(pickLogo(kit, 'mark', 'dark')).toEqual({ kind: 'icon', src: '/api/branding/icon-dark?v=1' })
  })
  it('horizontal and stacked lockups, light and dark', () => {
    expect(pickLogo(kit, 'horizontal', 'light')).toEqual({ kind: 'wordmark', src: '/api/branding/wordmark?v=1' })
    expect(pickLogo(kit, 'horizontal', 'dark')).toEqual({ kind: 'wordmark', src: '/api/branding/wordmark-dark?v=1' })
    expect(pickLogo(kit, 'stacked', 'light')).toEqual({ kind: 'stacked', src: '/api/branding/stacked?v=1' })
    expect(pickLogo(kit, 'stacked', 'dark')).toEqual({ kind: 'stacked', src: '/api/branding/stacked-dark?v=1' })
  })
  it('a missing file falls back: dark → light file, stacked → horizontal → mark → monogram', () => {
    const iconOnly = custom({ name: 'Northwind', icon_url: '/i.png', white_label: true })
    expect(pickLogo(iconOnly, 'mark', 'dark')).toEqual({ kind: 'icon', src: '/i.png' })
    expect(pickLogo(iconOnly, 'stacked', 'dark')).toEqual({ kind: 'icon', src: '/i.png' })
    expect(pickLogo(custom({ wordmark_url: '/w.svg' }), 'stacked', 'light')).toEqual({ kind: 'wordmark', src: '/w.svg' })
    expect(pickLogo(custom({ stacked_url: '/s.svg' }), 'stacked', 'dark')).toEqual({ kind: 'stacked', src: '/s.svg' })
    expect(pickLogo(custom({ name: 'northwind', white_label: true }), 'stacked', 'light')).toEqual({ kind: 'monogram', letter: 'N' })
  })
  it('pickBrandMark (header, sign-in) now uses the dark mark on the dark theme', () => {
    expect(pickBrandMark(kit, 'dark', { allowWordmark: false })).toEqual({ kind: 'icon', src: '/api/branding/icon-dark?v=1' })
  })
  it('<BrandLogo layout="stacked" /> renders the stacked file with the brand name as its alt text', () => {
    const el = mount(<BrandLogo branding={kit} theme="light" layout="stacked" />)
    expect(el.querySelector('[data-testid="brand-logo"]')?.getAttribute('data-mark')).toBe('stacked')
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/api/branding/stacked?v=1')
    expect(el.querySelector('img')?.getAttribute('alt')).toBe('Operation Kit')
  })
})

describe('<BrandLogo /> with live /api/branding', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  function mockBranding(b: Partial<Branding>) {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(b), { status: 200 }))
  }

  it('shows the uploaded logo once branding loads (not a placeholder, not a glyph)', async () => {
    mockBranding({ name: 'Northwind Ops', icon_url: '/api/branding/icon?v=42', wordmark_url: null, white_label: true })
    await invalidateBranding()
    const el = mount(<BrandLogo theme="light" />)
    const logo = () => el.querySelector('[data-testid="brand-logo"]')
    await until(() => logo()?.getAttribute('data-mark') === 'icon')
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/api/branding/icon?v=42')
    expect(el.textContent).toContain('Northwind Ops')
    expect(el.textContent).not.toContain('›')
  })

  it('shows the shipped default wordmark on a default install', async () => {
    mockBranding({ name: 'Operation Kit', wordmark_url: '/api/branding/wordmark?v=1', icon_url: '/api/branding/icon?v=1' })
    await invalidateBranding()
    const el = mount(<BrandLogo theme="light" />)
    await until(() => el.querySelector('[data-testid="brand-logo"]')?.getAttribute('data-mark') === 'wordmark')
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/api/branding/wordmark?v=1')
    expect(el.querySelector('img')?.getAttribute('alt')).toBe('Operation Kit')
  })

  it('updates every mounted logo immediately after the Branding panel saves', async () => {
    mockBranding({ name: 'Before', icon_url: '/a.png' })
    await invalidateBranding()
    const el = mount(<BrandLogo theme="light" />)
    await until(() => (el.textContent ?? '').includes('Before'))
    await invalidateBranding({ name: 'After', icon_url: '/b.png?v=2' })
    await until(() => (el.textContent ?? '').includes('After'))
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/b.png?v=2')
    expect(document.title).toBe('After')
  })
})
