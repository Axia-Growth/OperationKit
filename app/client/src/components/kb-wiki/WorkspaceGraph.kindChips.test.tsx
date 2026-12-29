// @vitest-environment jsdom
/** obj 904937: a workspace with ~45 page kinds shows a short set of filter chips; the rest sit behind "More filters". No filter is removed. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { KIND_CHIPS_SHOWN, WorkspaceGraph, splitKindChips } from './WorkspaceGraph'
import { __resetKbResource } from '../../lib/kbResource'

const KINDS = 45
// kind-01 is the biggest (45 pages in the counts), kind-45 the smallest (1).
const kindOf = (i: number) => `kind-${String(i + 1).padStart(2, '0')}`
const GRAPH = {
  root: '/kb/busy',
  nodes: Array.from({ length: KINDS }, (_, i) => ({ rel: `${kindOf(i)}/page.md`, title: `Page ${i + 1}`, kind: kindOf(i), degree: 0 })),
  links: [],
  counts: { pages: KINDS, links: 0, isolated: KINDS, by_kind: Object.fromEntries(Array.from({ length: KINDS }, (_, i) => [kindOf(i), KINDS - i])) },
  truncated: false,
}

async function flush() {
  for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('splitKindChips', () => {
  const kinds = (n: number) => Array.from({ length: n }, (_, i) => [kindOf(i), n - i] as const)

  it('a short list shows whole, with nothing behind More filters', () => {
    for (const n of [0, 3, KIND_CHIPS_SHOWN, KIND_CHIPS_SHOWN + 2]) {
      const r = splitKindChips(kinds(n), new Set())
      expect(r.shown).toHaveLength(n)
      expect(r.more).toEqual([])
    }
  })

  it('a long list shows the biggest few; shown + more is every kind, once', () => {
    const all = kinds(KINDS)
    const r = splitKindChips(all, new Set())
    expect(r.shown.map(k => k[0])).toEqual(all.slice(0, KIND_CHIPS_SHOWN).map(k => k[0]))
    expect(r.more).toHaveLength(KINDS - KIND_CHIPS_SHOWN)
    expect([...r.shown, ...r.more].map(k => k[0]).sort()).toEqual(all.map(k => k[0]).sort())
  })

  it('a switched-off kind always stays in sight', () => {
    const r = splitKindChips(kinds(KINDS), new Set(['kind-40']))
    expect(r.shown.map(k => k[0])).toContain('kind-40')
    expect(r.more.map(k => k[0])).not.toContain('kind-40')
    expect(r.shown.length + r.more.length).toBe(KINDS)
  })
})

describe('WorkspaceGraph: kind filter chips', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    __resetKbResource()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(GRAPH), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  })
  afterEach(() => {
    root.unmount()
    host.remove()
    vi.unstubAllGlobals()
  })

  const chips = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Show or hide page kinds"] button[aria-pressed]')]
  const moreButton = () => host.querySelector<HTMLButtonElement>('[data-testid="more-kind-filters"]')!
  const nodes = () => [...host.querySelectorAll('g[data-rel]')].map(g => g.getAttribute('data-rel'))

  it('45 kinds: 6 chips show, "More filters (39)" opens the rest, and every filter still works', async () => {
    flushSync(() => root.render(<WorkspaceGraph workspace="busy" onOpenNote={() => {}} />))
    await flush()
    expect(nodes()).toHaveLength(KINDS)
    expect(chips()).toHaveLength(KIND_CHIPS_SHOWN)
    expect(moreButton().textContent).toBe(`More filters (${KINDS - KIND_CHIPS_SHOWN})`)
    expect(moreButton().getAttribute('aria-expanded')).toBe('false')

    flushSync(() => moreButton().click())
    expect(chips()).toHaveLength(KINDS)
    expect(moreButton().getAttribute('aria-expanded')).toBe('true')
    expect(moreButton().textContent).toBe('Fewer filters')

    // A filter from behind "More filters" still hides its pages.
    const last = chips()[KINDS - 1]
    flushSync(() => last.click())
    await flush()
    expect(last.getAttribute('aria-pressed')).toBe('false')
    expect(nodes()).not.toContain('kind-45/page.md')
    expect(nodes()).toHaveLength(KINDS - 1)

    // Closed again: the switched-off chip stays in sight beside the short set.
    flushSync(() => moreButton().click())
    expect(chips()).toHaveLength(KIND_CHIPS_SHOWN + 1)
    expect(chips().filter(c => c.getAttribute('aria-pressed') === 'false')).toHaveLength(1)
    expect(moreButton().textContent).toBe(`More filters (${KINDS - KIND_CHIPS_SHOWN - 1})`)
  })
})
