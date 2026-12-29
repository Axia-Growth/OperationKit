import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_VIEW, MEMORY_VIEW_KEY, initialMemoryView, lastMemoryView, memoryOpensOnGraph,
  memoryViewFromSearch, rememberMemoryView, writeMemoryViewToUrl,
} from './memoryViewPref'

/* obj 904937: Memory opens on the notes list; a link wins; the last pick is remembered. */
beforeEach(() => {
  window.localStorage.clear()
  window.history.replaceState(null, '', '/knowledge')
})

describe('which Memory view opens', () => {
  it('the notes list, when there is no link and nothing remembered', () => {
    expect(DEFAULT_MEMORY_VIEW).toBe('notes')
    expect(initialMemoryView('')).toBe('notes')
    expect(memoryOpensOnGraph()).toBe(false)
  })

  it('reads the view a link names', () => {
    expect(memoryViewFromSearch('?view=graph')).toBe('graph')
    expect(memoryViewFromSearch('?view=notes')).toBe('notes')
    expect(memoryViewFromSearch('?view=list')).toBe('notes')
    expect(memoryViewFromSearch('?view=access')).toBe('access')
    expect(memoryViewFromSearch('?view=nonsense')).toBeNull()
    expect(memoryViewFromSearch('?path=/kb/a.md')).toBeNull()
  })

  it('remembers the last pick', () => {
    expect(lastMemoryView()).toBeNull()
    rememberMemoryView('graph')
    expect(window.localStorage.getItem(MEMORY_VIEW_KEY)).toBe('graph')
    expect(lastMemoryView()).toBe('graph')
    expect(initialMemoryView('')).toBe('graph')
    expect(memoryOpensOnGraph()).toBe(true)
    rememberMemoryView('notes')
    expect(initialMemoryView('')).toBe('notes')
  })

  it('a link wins over the remembered view, both ways', () => {
    rememberMemoryView('notes')
    expect(initialMemoryView('?view=graph')).toBe('graph')
    rememberMemoryView('graph')
    expect(initialMemoryView('?view=notes')).toBe('notes')
  })

  it('a stored value that is not a view is ignored', () => {
    window.localStorage.setItem(MEMORY_VIEW_KEY, 'kanban')
    expect(lastMemoryView()).toBeNull()
    expect(initialMemoryView('')).toBe('notes')
  })

  it('writes the picked view to the address bar, keeping other parameters', () => {
    window.history.replaceState(null, '', '/knowledge?path=%2Fkb%2Fa.md')
    writeMemoryViewToUrl('graph')
    expect(window.location.pathname).toBe('/knowledge')
    expect(new URLSearchParams(window.location.search).get('view')).toBe('graph')
    expect(new URLSearchParams(window.location.search).get('path')).toBe('/kb/a.md')
    writeMemoryViewToUrl('notes')
    expect(new URLSearchParams(window.location.search).get('view')).toBe('notes')
  })
})
