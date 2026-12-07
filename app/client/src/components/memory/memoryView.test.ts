import { describe, expect, it } from 'vitest'
import { folderTag, friendlyDate, hiddenFor, noteExcerpt, restrictedOf, stripHtmlComments } from './memoryView'
import type { MemoryRole } from '../../../../shared/memory-access'

const role = (key: string, grants: MemoryRole['grants']): MemoryRole => ({ key, kind: 'bot', label: key, who: '', grants })

describe('Memory view helpers (obj 902314)', () => {
  it('folderTag: a note carries its folder as its tag', () => {
    expect(folderTag('decisions/2026-pricing.md')).toBe('#decisions')
    expect(folderTag('index.md')).toBe('#top level')
    expect(folderTag('runbooks', true)).toBe('#runbooks')
  })

  it('noteExcerpt: the first real paragraph as plain text', () => {
    const md = '---\ndate: 2026-12-05\n---\n# Pricing decisions\n\nPro is **$59** for [new customers](https://x.y) from Dec 5. See [[plan-limits|Plan limits]] and [[topics/annual]].\n\nSecond paragraph.'
    expect(noteExcerpt(md)).toBe('Pro is $59 for new customers from Dec 5. See Plan limits and annual.')
    expect(noteExcerpt('# Only a heading')).toBe('')
    const long = noteExcerpt(`# T\n\n${'word '.repeat(100)}`, 40)
    expect(long.length).toBeLessThanOrEqual(41)
    expect(long.endsWith('…')).toBe(true)
  })

  it('friendlyDate: today, yesterday, weekday, then a date', () => {
    const now = new Date(2026, 11, 5, 15, 0) // Sat Dec 5 2026
    expect(friendlyDate('2026-12-05', now)).toBe('Today')
    expect(friendlyDate('2026-12-04', now)).toBe('Yesterday')
    expect(friendlyDate('2026-12-02', now)).toBe('Wed')
    expect(friendlyDate('2026-11-20', now)).toBe('Nov 20')
    expect(friendlyDate('2025-11-20', now)).toBe('Nov 20, 2025')
    expect(friendlyDate(null, now)).toBe('')
    expect(friendlyDate('not a date', now)).toBe('')
  })

  it('hiddenFor / restrictedOf follow folder grants', () => {
    const rels = ['decisions/a.md', 'topics/b.md', 'index.md']
    const owner = role('owner', [{ prefix: '', mode: 'edit' }])
    const decider = role('decider', [{ prefix: 'decisions/', mode: 'read' }])
    expect(hiddenFor(rels, owner)).toBeNull()
    expect(hiddenFor(rels, null)).toBeNull()
    expect([...hiddenFor(rels, decider)!]).toEqual(['topics/b.md', 'index.md'])
    expect([...restrictedOf(rels, [owner, decider])]).toEqual(['topics/b.md', 'index.md'])
    expect(restrictedOf(rels, [owner]).size).toBe(0)
  })
})

describe('stripHtmlComments (obj 902541)', () => {
  it('removes ordinary comments and keeps the text around them', () => {
    expect(stripHtmlComments('a <!-- x --> b <!--\nmulti\nline\n--> c')).toBe('a  b  c')
  })

  it('leaves no comment opener behind when cutting one comment forms another', () => {
    for (const s of ['<!<!-- -->-- hidden -->shown', '<!<!---->--', '<<!-- x -->!-- y --> z', 'a <!-- never closed']) {
      expect(stripHtmlComments(s), s).not.toContain('<!--')
    }
    expect(stripHtmlComments('<!<!-- -->-- hidden -->shown')).toBe('shown')
  })

  it('an excerpt never carries a comment opener', () => {
    expect(noteExcerpt('<!<!-- -->-- secret note -->Real first paragraph.')).toBe('Real first paragraph.')
  })
})
