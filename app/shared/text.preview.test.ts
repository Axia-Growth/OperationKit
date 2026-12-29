import { describe, it, expect } from 'vitest'
import { plainPreview, stripMarkdown } from './text'

describe('stripMarkdown / plainPreview (obj 904932)', () => {
  it('strips bold, italic and strikethrough markers and keeps the words', () => {
    expect(stripMarkdown('**Done:** the *first* PR is __open__ and ~~closed~~ _merged_.')).toBe('Done: the first PR is open and closed merged.')
  })

  it('strips inline code and code fences and keeps the code words', () => {
    expect(stripMarkdown('Run `npm test` then:\n```bash\nnpm run build\n```')).toBe('Run npm test then:\n\nnpm run build')
  })

  it('strips heading hashes', () => {
    expect(stripMarkdown('# Status\n## Next step ##\nShip it')).toBe('Status\nNext step\nShip it')
  })

  it('strips list dashes, numbers, task boxes and block quotes', () => {
    expect(stripMarkdown('- one\n* two\n+ three\n1. four\n2) five\n- [x] six\n> seven')).toBe('one\ntwo\nthree\nfour\nfive\nsix\nseven')
  })

  it('keeps the link text and drops the address', () => {
    expect(stripMarkdown('See [PR 1271](https://github.com/a/b/pull/1271) and ![shot](x.png) and [the doc][1].')).toBe('See PR 1271 and shot and the doc.')
    expect(stripMarkdown('[wiki](https://en.wikipedia.org/wiki/Loop_(music))')).toBe('wiki')
  })

  it('leaves snake_case names, bare URLs and maths alone', () => {
    expect(stripMarkdown('set loops_enabled and plain_summary; 2 * 3 * 4; https://x.test/a_b')).toBe('set loops_enabled and plain_summary; 2 * 3 * 4; https://x.test/a_b')
  })

  it('drops a marker left unpaired by an earlier cut', () => {
    expect(stripMarkdown('PR is open, **CI gre')).toBe('PR is open, CI gre')
  })

  it('plainPreview is one clean line', () => {
    const md = '## Update\n\n- **PR 1271** is open: [link](https://example.com)\n- `gate` is green'
    expect(plainPreview(md)).toBe('Update PR 1271 is open: link gate is green')
    expect(plainPreview(md)).not.toMatch(/[*`#[\]]/)
  })

  it('plainPreview cuts on a word boundary with an ellipsis', () => {
    const out = plainPreview('**Opened** the pull request and waited for every check to finish', 40)
    expect(out).toBe('Opened the pull request and waited for…')
    expect(out.length).toBeLessThanOrEqual(40)
  })

  it('plainPreview of nothing is empty', () => {
    expect(plainPreview(null)).toBe('')
    expect(plainPreview(undefined)).toBe('')
    expect(plainPreview('  \n ')).toBe('')
    expect(plainPreview('```\n```')).toBe('')
  })
})
