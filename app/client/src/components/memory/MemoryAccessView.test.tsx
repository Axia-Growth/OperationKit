// @vitest-environment jsdom
/** obj 902314 — Memory's "Tags & access" view: what each role can open, by folder tag, with a preview line. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryAccessView } from './MemoryAccessView'
import { __resetKbResource } from '../../lib/kbResource'

const ACCESS = {
  root: '/kb/acme',
  total: 17,
  roles: [
    { key: 'owner', kind: 'owner', label: 'Owner', who: 'Install admins.', people: 1, grants: [{ prefix: '', mode: 'edit' }] },
    { key: 'member', kind: 'member', label: 'Members', who: 'People in this workspace.', people: 3, grants: [{ prefix: '', mode: 'edit' }] },
    { key: 'bot:decider', kind: 'bot', label: 'Decider', who: 'Chat bot. It reaches only decisions.', grants: [{ prefix: 'decisions/', mode: 'read' }] },
  ],
  folders: [
    { folder: 'decisions', notes: 12, access: { owner: { mode: 'edit', open: 12 }, member: { mode: 'edit', open: 12 }, 'bot:decider': { mode: 'read', open: 12 } } },
    { folder: 'topics', notes: 5, access: { owner: { mode: 'edit', open: 5 }, member: { mode: 'edit', open: 5 }, 'bot:decider': { mode: 'none', open: 0 } } },
  ],
}

async function flush() {
  for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('MemoryAccessView', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    __resetKbResource()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(ACCESS), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  })
  afterEach(() => { root.unmount(); host.remove(); vi.unstubAllGlobals() })

  it('draws the tag-by-role table and what the previewed role sees', async () => {
    const change = vi.fn()
    flushSync(() => root.render(<MemoryAccessView workspace="acme" viewAs="bot:decider" onViewAsChange={change} />))
    await flush()
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('/api/kb-wiki/graph/access?workspace=acme')
    const head = [...host.querySelectorAll('thead th')].map(t => t.textContent)
    expect(head).toEqual(['Tag', 'Notes', 'Owner', 'Members', 'Decider'])
    const rows = [...host.querySelectorAll('tbody tr')].map(r => [...r.children].map(c => c.textContent))
    expect(rows).toEqual([
      ['#decisions', '12', 'Can edit', 'Can edit', 'Can read'],
      ['#topics', '5', 'Can edit', 'Can edit', 'No access'],
    ])
    expect(host.textContent).toContain('Previewing as Decider')
    expect(host.textContent).toContain('Sees 12 of 17 notes. 1 tag is hidden, and links to hidden notes disappear from the graph.')
    // "Preview as" is a radio group; picking a role reports it up.
    const owner = [...host.querySelectorAll('[role="radio"]')].find(r => r.textContent === 'Owner') as HTMLElement
    flushSync(() => owner.click())
    expect(change).toHaveBeenCalledWith('owner')
  })
})
