// @vitest-environment jsdom
/** obj 902314 — Memory's graph: "Viewing as" leaves out what the role cannot open, restricted notes are dashed, a dot opens its details. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { KnowledgeGraphPane } from './KnowledgeGraphPane'
import { __resetKbResource } from '../../lib/kbResource'

const GRAPH = {
  root: '/kb/acme',
  nodes: [
    { rel: 'decisions/pricing.md', title: 'Pricing decisions', kind: 'decision', degree: 1 },
    { rel: 'topics/plan-limits.md', title: 'Plan limits', kind: 'topic', degree: 1 },
  ],
  links: [{ a: 'decisions/pricing.md', b: 'topics/plan-limits.md', kinds: ['wikilink'], label: null, weight: 1 }],
  counts: { pages: 2, links: 1, isolated: 0, by_kind: { decision: 1, topic: 1 } },
  truncated: false,
}
const ACCESS = {
  root: '/kb/acme',
  total: 2,
  roles: [
    { key: 'owner', kind: 'owner', label: 'Owner', who: '', people: 1, grants: [{ prefix: '', mode: 'edit' }] },
    { key: 'bot:decider', kind: 'bot', label: 'Decider', who: '', grants: [{ prefix: 'decisions/', mode: 'read' }] },
  ],
  folders: [],
}

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
async function flush() {
  for (let i = 0; i < 8; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('KnowledgeGraphPane (Memory graph)', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    __resetKbResource()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/kb-wiki/graph/access')) return json(ACCESS)
      if (url.startsWith('/api/kb-wiki/graph')) return json(GRAPH)
      if (url.startsWith('/api/docs/file')) return json({ path: '/kb/acme/topics/plan-limits.md', content: '# Plan limits\n\nPro allows 10 seats.', modifiedAt: new Date().toISOString(), writable: true })
      return json({})
    }))
  })
  afterEach(() => { root.unmount(); host.remove(); vi.unstubAllGlobals() })

  const rels = () => [...host.querySelectorAll('g[data-rel]')].map(g => g.getAttribute('data-rel'))

  it('as the owner: every note, the one the bot cannot open dashed; a dot opens its details', async () => {
    const open = vi.fn()
    flushSync(() => root.render(<KnowledgeGraphPane workspace="acme" onOpenPath={open} viewAs="owner" onViewAsChange={() => {}} />))
    await flush()
    expect(rels().sort()).toEqual(['decisions/pricing.md', 'topics/plan-limits.md'])
    expect(host.querySelector('g[data-rel="topics/plan-limits.md"]')!.getAttribute('data-restricted')).toBe('true')
    expect(host.querySelector('g[data-rel="decisions/pricing.md"]')!.getAttribute('data-restricted')).toBeNull()
    expect(host.textContent).toContain('Restricted notes are dashed')

    const dot = host.querySelector<SVGGElement>('g[data-rel="topics/plan-limits.md"]')!
    dot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    const panel = host.querySelector('aside[aria-label="About Plan limits"]')!
    expect(panel.textContent).toContain('Pro allows 10 seats.')
    expect(panel.textContent).toContain('#topics')
    expect(panel.textContent).toMatch(/OwnerCan edit/)
    expect(panel.textContent).toMatch(/DeciderNo access/)
    expect(panel.textContent).toContain('Pricing decisions')
    const btn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Open note')!
    btn.click()
    expect(open).toHaveBeenCalledWith('/kb/acme/topics/plan-limits.md')
  })

  it('viewing as a bot leaves out the notes it cannot open', async () => {
    flushSync(() => root.render(<KnowledgeGraphPane workspace="acme" onOpenPath={() => {}} viewAs="bot:decider" onViewAsChange={() => {}} />))
    await flush()
    expect(rels()).toEqual(['decisions/pricing.md'])
    expect(host.textContent).toContain('Decider can open 1 of the 2 notes drawn.')
  })
})
