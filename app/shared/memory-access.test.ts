import { describe, expect, it } from 'vitest'
import { folderRows, isRestricted, noteAccess, previewFor, topFolder, type MemoryRole } from './memory-access'

const role = (key: string, grants: MemoryRole['grants']): MemoryRole => ({ key, kind: 'bot', label: key, who: '', grants })
const OWNER = role('owner', [{ prefix: '', mode: 'edit' }])
const READER = role('reader', [{ prefix: 'decisions/', mode: 'read' }, { prefix: 'decisions/private/', mode: 'edit' }])
const NOBODY = role('nobody', [])

describe('memory access rules (obj 902314)', () => {
  it('the longest matching grant wins; no grant = none', () => {
    expect(noteAccess('decisions/a.md', READER.grants)).toBe('read')
    expect(noteAccess('decisions/private/b.md', READER.grants)).toBe('edit')
    expect(noteAccess('decisionsx/c.md', READER.grants)).toBe('none')
    expect(noteAccess('anything.md', OWNER.grants)).toBe('edit')
  })
  it('top folder of a path', () => {
    expect(topFolder('a/b/c.md')).toBe('a')
    expect(topFolder('index.md')).toBe('')
  })
  it('restricted = a role that sees something here cannot open it; empty roles do not count', () => {
    expect(isRestricted('topics/x.md', [OWNER, READER, NOBODY])).toBe(true)
    expect(isRestricted('decisions/x.md', [OWNER, READER, NOBODY])).toBe(false)
    expect(isRestricted('topics/x.md', [OWNER, NOBODY])).toBe(false)
  })
  it('folder rows and the preview line', () => {
    const rels = ['decisions/a.md', 'decisions/private/b.md', 'topics/t.md', 'index.md']
    const rows = folderRows(rels, [OWNER, READER])
    // Every decisions note opens for the reader, one only to read: the folder reads as "Can read".
    expect(rows.map(r => [r.folder, r.notes, r.access.reader.mode])).toEqual([['', 1, 'none'], ['decisions', 2, 'read'], ['topics', 1, 'none']])
    expect(rows[1].access.reader.open).toBe(2)
    expect(folderRows(['decisions/a.md', 'decisions/b.md', 'topics/t.md'], [role('part', [{ prefix: 'decisions/a', mode: 'edit' }])])[0].access.part).toEqual({ mode: 'some', open: 1 })
    expect(previewFor('reader', rows)).toEqual({ sees: 2, total: 4, hiddenFolders: 2 })
    expect(previewFor('owner', rows)).toEqual({ sees: 4, total: 4, hiddenFolders: 0 })
  })
})
