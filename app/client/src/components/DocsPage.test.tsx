import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Knowledge base page (obj 720348): ONE knowledge base, no SOURCE picker.
 * Mounted with the createRoot idiom used by AgentsPage.test.tsx.
 */

const calls: string[] = []
vi.mock('../lib/api', () => ({
  api: {
    get: (url: string) => {
      calls.push(url)
      return Promise.resolve({
        root: '/kb',
        label: 'Knowledge base',
        folders: [{ path: '/kb', label: 'Knowledge base' }, { path: '/old/beta', label: 'beta' }],
        writeRoots: ['/kb'],
        tree: [
          { name: 'workspaces', path: '/kb/workspaces', type: 'dir', children: [] },
          { name: 'index.md', path: '/kb/index.md', type: 'file' },
        ],
      })
    },
    put: () => Promise.resolve({}),
  },
}))
// The editor and the import panel are not under test here.
vi.mock('@blocknote/react', () => ({ useCreateBlockNote: () => ({}) }))
vi.mock('@blocknote/mantine', () => ({ BlockNoteView: () => null }))
vi.mock('@blocknote/core', () => ({ BlockNoteSchema: { create: () => ({}) }, defaultBlockSpecs: {} }))
vi.mock('@blocknote/mantine/style.css', () => ({}))
vi.mock('./docs-page.css', () => ({}))
vi.mock('./docs/MermaidBlock', () => ({ mermaidBlockSpec: () => ({}) }))
vi.mock('./KnowledgeImport', () => ({ KnowledgeImportPanel: () => null, useKnowledgeImportEnabled: () => true }))
vi.mock('./kb-wiki/KnowledgeGraphPane', () => ({ KnowledgeGraphPane: ({ workspace, viewAs }: { workspace: string; viewAs: string }) => <div data-testid="kb-graph">graph of {workspace} as {viewAs}</div> }))
vi.mock('./memory/MemoryAccessView', () => ({ MemoryAccessView: ({ workspace }: { workspace: string }) => <div data-testid="kb-access">access of {workspace}</div> }))
vi.mock('./memory/MemoryNotesList', () => ({ MemoryNotesList: ({ workspace }: { workspace: string }) => <div data-testid="kb-notes">notes of {workspace}</div> }))

const { DocsPage, pageLocation } = await import('./DocsPage')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0))
}

let container: HTMLElement
let root: Root

beforeEach(() => {
  calls.length = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  flushSync(() => { root.unmount() })
  container.remove()
})

const tab = (name: string) => [...container.querySelectorAll('[role="tab"]')].find(t => t.textContent?.trim() === name) as HTMLElement | undefined

describe('DocsPage — one knowledge base', () => {
  it('has no source picker and loads one tree', async () => {
    flushSync(() => { root.render(<DocsPage workspace="all" />) })
    await settle()
    flushSync(() => { tab('Notes')!.click() })
    await settle()
    expect(container.querySelector('select')).toBeNull()
    expect(container.textContent).not.toMatch(/Source/)
    expect(container.textContent).not.toMatch(/Second brain|AI workspace|Projects/)
    expect(container.textContent).toMatch(/Memory/)
    expect(container.textContent).toMatch(/workspaces/)
    expect(container.textContent).toMatch(/index/)
    // A single request for the whole knowledge base — never a ?root= source switch.
    expect(calls).toEqual(['/docs/tree'])
  })
})

describe('Memory views (obj 902314; graph since obj 900674)', () => {
  it('opens on the graph tab, viewing as the owner', async () => {
    flushSync(() => { root.render(<DocsPage workspace="acme" />) })
    await settle()
    expect(container.querySelector('h1')?.textContent).toBe('Memory')
    expect(container.querySelector('[data-testid="kb-graph"]')?.textContent).toBe('graph of acme as owner')
    expect(tab('Graph')!.getAttribute('aria-selected')).toBe('true')
    expect([...container.querySelectorAll('[role="tab"]')].map(t => t.textContent?.trim())).toEqual(['Notes', 'Graph', 'Tags & access'])
    expect(container.textContent).not.toMatch(/No page open/)
  })

  it('Tags & access shows who can see what; Notes shows the notes list beside the page tree', async () => {
    flushSync(() => { root.render(<DocsPage workspace="acme" />) })
    await settle()
    flushSync(() => { tab('Tags & access')!.click() })
    await settle()
    expect(container.querySelector('[data-testid="kb-access"]')?.textContent).toBe('access of acme')
    expect(container.querySelector('[data-testid="kb-graph"]')).toBeNull()
    flushSync(() => { tab('Notes')!.click() })
    await settle()
    expect(container.querySelector('[data-testid="kb-notes"]')?.textContent).toBe('notes of acme')
    expect(container.querySelector('[aria-label="Pages"]')).toBeTruthy()
  })

  it('keeps Calls, Set up and Import files in the page header', async () => {
    flushSync(() => { root.render(<DocsPage workspace="acme" />) })
    await settle()
    const links = [...container.querySelectorAll('a')].map(a => a.getAttribute('href'))
    expect(links).toEqual(expect.arrayContaining(['/knowledge/calls', '/knowledge/setup']))
    expect([...container.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Import files')).toBe(true)
  })
})

describe('pageLocation', () => {
  const folders = [{ path: '/kb', label: 'Knowledge base' }, { path: '/old/beta', label: 'beta' }]
  it('is the path inside the knowledge base', () => {
    expect(pageLocation('/kb/workspaces/acme/people/dana.md', '/kb', folders)).toBe('workspaces/acme/people/dana.md')
  })
  it('keeps the folder label for a folder stored outside the root', () => {
    expect(pageLocation('/old/beta/notes.md', '/kb', folders)).toBe('beta/notes.md')
  })
})
