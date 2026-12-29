import { describe, it, expect } from 'vitest'
import { stripMarkdown } from './text'

// CodeQL js/incomplete-multi-character-sanitization: one pass of the tag
// remover could join the text around a removed tag into a new tag.
describe('stripMarkdown on nested tags (codeql 905254)', () => {
  it('a tag wrapped around another tag does not leave a tag behind', () => {
    const out = stripMarkdown('hello <<b>script>alert(1)<<b>/script> world')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).not.toMatch(/<\/?[a-zA-Z][^>]*>/)
    expect(out).toBe('hello alert(1) world')
  })

  it('ordinary text and tags come out exactly as before', () => {
    expect(stripMarkdown('a <b>bold</b> and <br/> word')).toBe('a bold and word')
    expect(stripMarkdown('1 < 2 and 3 > 2')).toBe('1 < 2 and 3 > 2')
    expect(stripMarkdown('see <https://example.com/x> now')).toBe('see https://example.com/x now')
    expect(stripMarkdown('**bold** `code` [link](https://x.y)')).toBe('bold code link')
  })
})
