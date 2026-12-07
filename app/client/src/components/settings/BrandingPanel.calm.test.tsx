// @vitest-environment jsdom
/**
 * Settings › Branding in the Calm layout (obj 902315, Figma 36:4246): product
 * name, the logo kit as four rows (each with its light and dark file), ONE
 * accent colour, and a live preview drawn on a light and a dark ground at once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { BrandingPanel, LOGO_ROWS } from './BrandingPanel'
import { DEFAULT_BRANDING } from '../../hooks/useBranding'
import { cleanup, click, render } from '../../test/render'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin', workspaces: [] } }),
}))

const RAW_COLOUR = /\b(?:bg|text|border|ring)-(?:white|black|gray|slate|zinc|neutral|stone|red|green|blue|yellow|amber|emerald|orange|sky|indigo|violet|purple|pink|rose|lime|teal|cyan)(?:-\d{2,3})?\b/
const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => ({
    ok: true,
    json: async () => (init?.method === 'POST' && url === '/api/branding'
      ? { ...DEFAULT_BRANDING, tokens: { ...DEFAULT_BRANDING.tokens, accent: '#c8643f' } }
      : { ...DEFAULT_BRANDING, stacked_url: '/api/branding/stacked' }),
  }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const setValue = (el: HTMLInputElement, v: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })

describe('Branding in the Calm layout', () => {
  it('the logo kit is four rows (horizontal, stacked, mark, favicon), each with light and dark files where the kit has them', async () => {
    const { container } = await render(<BrandingPanel />)
    expect(LOGO_ROWS.map(r => r.label)).toEqual(['Horizontal logo', 'Stacked logo', 'Mark', 'Favicon'])
    const rows = [...container.querySelectorAll('[data-logo-row]')]
    expect(rows.map(r => r.getAttribute('data-logo-row'))).toEqual(['horizontal', 'stacked', 'mark', 'favicon'])
    // Every one of the seven upload slots is still reachable.
    for (const label of ['Horizontal logo (light)', 'Horizontal logo (dark)', 'Stacked logo (light)', 'Stacked logo (dark)', 'Mark (light)', 'Mark (dark)', 'Favicon']) {
      expect(container.querySelector(`input[type="file"][aria-label="Upload ${label}"]`), label).toBeTruthy()
    }
    // A set file says Replace and offers Clear; an empty one says Upload.
    const stacked = container.querySelector('[data-logo-slot="Stacked logo (light)"]')!
    expect(stacked.textContent).toContain('Replace')
    expect(stacked.querySelector('button[aria-label="Clear Stacked logo (light)"]')).toBeTruthy()
    const mark = container.querySelector('[data-logo-slot="Mark (light)"]')!
    expect(mark.textContent).toContain('Upload')
    expect(mark.querySelector('button')).toBeNull()
  })

  it('the live preview shows the draft accent on a light and a dark ground, before Save', async () => {
    const { container } = await render(<BrandingPanel />)
    const frames = [...container.querySelectorAll<HTMLElement>('[data-brand-preview]')]
    expect(frames.map(f => f.getAttribute('data-brand-preview'))).toEqual(['light', 'dark'])
    expect(frames[0].closest('.theme-scope-light')).toBeTruthy()
    expect(frames[1].closest('.theme-scope-dark')).toBeTruthy()
    for (const f of frames) {
      expect(f.textContent).toContain('Needs you')
      expect(f.textContent).toContain('Ready for review')
      expect(f.textContent).toContain('Approve')
    }
    const hex = container.querySelector<HTMLInputElement>('#hexbranding-accent, input.font-mono')!
    await setValue(hex, '#c8643f')
    expect(frames[0].style.getPropertyValue('--accent').toLowerCase()).toBe('#c8643f')
    expect(frames[1].style.getPropertyValue('--accent').toLowerCase()).toBe('#c8643f')
    // Nothing saved yet.
    expect(fetchMock.mock.calls.some(([u, i]) => u === '/api/branding' && (i as RequestInit | undefined)?.method === 'POST')).toBe(false)
  })

  it('Save branding sends the one accent', async () => {
    const { container } = await render(<BrandingPanel />)
    const hex = container.querySelector<HTMLInputElement>('input.font-mono')!
    await setValue(hex, '#c8643f')
    await click([...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save branding')!)
    const post = fetchMock.mock.calls.find(([u, i]) => u === '/api/branding' && (i as RequestInit | undefined)?.method === 'POST')!
    expect(JSON.parse(String((post[1] as RequestInit).body)).tokens.accent).toBe('#c8643f')
  })

  it('uses tokens only — no raw palette colours', async () => {
    const { container } = await render(<BrandingPanel />)
    const classes = [...container.querySelectorAll('*')].flatMap(el => [...el.classList])
    expect(classes.filter(c => RAW_COLOUR.test(c))).toEqual([])
    // The old fixed-hex tile styles are gone too.
    expect(container.innerHTML).not.toMatch(/background:\s*#(?:ffffff|191919)/i)
  })
})
