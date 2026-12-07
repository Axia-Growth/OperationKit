// @vitest-environment jsdom
/** obj 902314 — Memory's notes list: one bounded page at a time, newest first, a row opens the note. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryNotesList } from './MemoryNotesList'

const note = (i: number) => ({ rel: `notes/n${i}.md`, title: `Note ${i}`, kind: 'note', summary: '', updated: null })

async function flush() {
  for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('MemoryNotesList', () => {
  let host: HTMLDivElement
  let root: Root
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    fetchMock = vi.fn(async (url: string) => {
      const offset = Number(new URL(url, 'http://x').searchParams.get('offset') ?? 0)
      const notes = offset === 0 ? Array.from({ length: 50 }, (_, i) => note(i)) : [note(50)]
      return new Response(JSON.stringify({ root: '/kb/acme', notes, total: 51, offset, limit: 50 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => { root.unmount(); host.remove(); vi.unstubAllGlobals() })

  it('pages 50 at a time and opens a note by its full path', async () => {
    const open = vi.fn()
    flushSync(() => root.render(<MemoryNotesList workspace="acme" onOpen={open} />))
    await flush()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/kb-wiki/notes?workspace=acme&limit=50')
    expect(host.querySelectorAll('[role="rowgroup"] [role="row"]')).toHaveLength(50)
    expect(host.textContent).toContain('51 notes')
    const more = [...host.querySelectorAll('button')].find(b => b.textContent === 'Show more')!
    flushSync(() => more.click())
    await flush()
    expect(fetchMock.mock.calls[1][0]).toBe('/api/kb-wiki/notes?workspace=acme&offset=50&limit=50')
    expect(host.querySelectorAll('[role="rowgroup"] [role="row"]')).toHaveLength(51)
    expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Show more')).toBe(false)
    flushSync(() => (host.querySelector('[role="rowgroup"] [role="row"]') as HTMLElement).click())
    expect(open).toHaveBeenCalledWith('/kb/acme/notes/n0.md')
  })
})
