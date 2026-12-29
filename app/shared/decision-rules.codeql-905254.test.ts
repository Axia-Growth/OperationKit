import { describe, it, expect } from 'vitest'
import { stripCardRefs } from './decision-rules'

// CodeQL js/polynomial-redos: `\s*#?\s*` let two whitespace runs share one long
// run of spaces, so a card word followed by spaces and no number cost n².
describe('stripCardRefs on hostile input (codeql 905254)', () => {
  it('a card word followed by 100k spaces is handled in linear time', () => {
    const hostile = 'card' + ' '.repeat(100_000) + 'x'
    const t0 = performance.now()
    const out = stripCardRefs(hostile)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(out).toBe(hostile)
  })

  it('ordinary references are removed exactly as before', () => {
    expect(stripCardRefs('Approve for card #902801?')).toBe('Approve for  ?')
    expect(stripCardRefs('obj 902805 needs a key')).toBe('  needs a key')
    expect(stripCardRefs('objective  #  12 and decision#483 and Cards 7')).toBe('  and   and  ')
    expect(stripCardRefs('card # 5, card  9, card#\t7')).toBe(' ,  ,  ')
    expect(stripCardRefs('loop L-31 on PR 12')).toBe('loop   on PR 12')
    expect(stripCardRefs('see #123456 and card x')).toBe('see   and card x')
    expect(stripCardRefs('card ## 5 stays, card 5x stays')).toBe('card ## 5 stays, card 5x stays')
  })
})
