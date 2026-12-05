// @vitest-environment jsdom
/**
 * Home Screen app layout (obj 902333): the page runs edge to edge
 * (viewport-fit=cover), the shell pads by the safe-area insets, and a fold or
 * unfold (the viewport changes size) re-lays the page out without being taken
 * for the on-screen keyboard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { act } from 'react'
import { SAFE_BOTTOM, SAFE_LEFT, SAFE_RIGHT, SAFE_TOP, SHELL_SIDE_INSETS } from './lib/safeArea'
import { useOnScreenKeyboard } from './hooks/useOnScreenKeyboard'
import { useMediaQuery } from './hooks/useMediaQuery'

const INDEX_HTML = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8')

describe('index.html install metadata', () => {
  it('runs edge to edge so the safe-area insets are real (viewport-fit=cover)', () => {
    const viewport = INDEX_HTML.match(/<meta name="viewport" content="([^"]+)"/)?.[1] ?? ''
    expect(viewport.split(',').map(s => s.trim())).toEqual(
      expect.arrayContaining(['width=device-width', 'initial-scale=1.0', 'viewport-fit=cover']),
    )
  })

  it('opens full screen from the Home Screen', () => {
    expect(INDEX_HTML).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
    expect(INDEX_HTML).toContain('<meta name="mobile-web-app-capable" content="yes" />')
  })

  it('names nothing on another origin (every asset is a same-origin path)', () => {
    const urls = [...INDEX_HTML.matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1])
    expect(urls.length).toBeGreaterThan(0)
    for (const u of urls) expect(u.startsWith('/') && !u.startsWith('//')).toBe(true)
  })
})

describe('safe-area insets', () => {
  it('the shell pads every edge by its inset', () => {
    expect([SAFE_TOP, SAFE_BOTTOM, SAFE_LEFT, SAFE_RIGHT]).toEqual([
      'env(safe-area-inset-top)', 'env(safe-area-inset-bottom)', 'env(safe-area-inset-left)', 'env(safe-area-inset-right)',
    ])
    expect(SHELL_SIDE_INSETS).toEqual({ paddingLeft: SAFE_LEFT, paddingRight: SAFE_RIGHT })
  })

  it('the app shell, both top bars and the bottom bar use them', () => {
    const layout = fs.readFileSync(path.resolve(__dirname, 'components', 'Layout.tsx'), 'utf8')
    // root shell (sides), desktop bar + phone bar (top), bottom tab bar (sides + bottom)
    expect(layout.match(/SHELL_SIDE_INSETS/g)?.length).toBeGreaterThanOrEqual(3)
    expect(layout.match(/\$\{SAFE_TOP\}/g)?.length).toBe(2)
    expect(layout).toContain('paddingBottom: SAFE_BOTTOM')
    const authCard = fs.readFileSync(path.resolve(__dirname, 'components', 'login', 'AuthCard.tsx'), 'utf8')
    for (const v of ['SAFE_TOP', 'SAFE_BOTTOM', 'SAFE_LEFT', 'SAFE_RIGHT']) expect(authCard).toContain(`\${${v}}`)
  })
})

/* A fake foldable: a coarse pointer, a layout viewport and a visual viewport
   that both change size together when the phone folds or unfolds. */
function foldable(width: number, height: number) {
  const vvListeners = new Map<string, Set<() => void>>()
  const mqListeners = new Map<string, Set<() => void>>()
  const state = { width, height }
  const vv = {
    get height() { return state.height }, get width() { return state.width }, scale: 1,
    addEventListener: (t: string, l: () => void) => { if (!vvListeners.has(t)) vvListeners.set(t, new Set()); vvListeners.get(t)!.add(l) },
    removeEventListener: (t: string, l: () => void) => { vvListeners.get(t)?.delete(l) },
  }
  const matches = (q: string) => {
    if (q === '(pointer: coarse)') return true
    const min = q.match(/min-width:\s*(\d+)px/)
    if (min) return state.width >= Number(min[1])
    const max = q.match(/max-width:\s*(\d+)px/)
    if (max) return state.width <= Number(max[1])
    return false
  }
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
  Object.defineProperty(window, 'innerHeight', { get: () => state.height, configurable: true })
  Object.defineProperty(window, 'innerWidth', { get: () => state.width, configurable: true })
  window.matchMedia = ((q: string) => ({
    get matches() { return matches(q) },
    media: q,
    addEventListener: (_t: string, l: () => void) => { if (!mqListeners.has(q)) mqListeners.set(q, new Set()); mqListeners.get(q)!.add(l) },
    removeEventListener: (_t: string, l: () => void) => { mqListeners.get(q)?.delete(l) },
  })) as unknown as typeof window.matchMedia
  return {
    /** Fold or unfold: both viewports change, then the browser fires its events. */
    resize(w: number, h: number) {
      state.width = w; state.height = h
      vvListeners.get('resize')?.forEach(l => l())
      window.dispatchEvent(new Event('resize'))
      mqListeners.forEach(set => set.forEach(l => l()))
    },
  }
}

describe('fold / unfold', () => {
  let host: HTMLElement
  let root: Root
  const seen: Array<{ keyboard: boolean; wide: boolean }> = []
  function Probe() {
    const kb = useOnScreenKeyboard()
    const wide = useMediaQuery('(min-width: 640px)')
    seen.push({ keyboard: kb.open, wide })
    return <div data-keyboard={kb.open ? 'open' : 'closed'} data-wide={wide ? 'yes' : 'no'} />
  }
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); seen.length = 0 })
  afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.restoreAllMocks() })

  it('closed (narrow) → open (wide) → landscape → closed: the layout follows and no keyboard is invented', async () => {
    // Closed outer screen, upright: narrow, phone layout.
    const phone = foldable(360, 780)
    flushSync(() => root.render(<Probe />))
    const probe = () => host.firstElementChild as HTMLElement
    expect(probe().dataset.wide).toBe('no')
    expect(probe().dataset.keyboard).toBe('closed')
    // Unfold: the inner screen is wide enough for the desktop bar.
    await act(async () => { phone.resize(760, 820) })
    expect(probe().dataset.wide).toBe('yes')
    expect(probe().dataset.keyboard).toBe('closed')
    // Open and on its side (landscape-ish).
    await act(async () => { phone.resize(1000, 620) })
    expect(probe().dataset.wide).toBe('yes')
    expect(probe().dataset.keyboard).toBe('closed')
    // Fold again: back to the phone layout.
    await act(async () => { phone.resize(360, 780) })
    expect(probe().dataset.wide).toBe('no')
    expect(probe().dataset.keyboard).toBe('closed')
    expect(seen.some(s => s.keyboard)).toBe(false)
  })
})
