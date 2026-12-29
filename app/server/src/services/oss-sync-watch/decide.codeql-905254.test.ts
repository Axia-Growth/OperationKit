// CodeQL js/incomplete-sanitization (obj 905254): a markdown table cell must
// escape the backslash before the pipe, or an input `\|` still ends the cell.
import { describe, it, expect } from 'vitest'
import { md } from './decide.js'

/** Pipes that are NOT escaped (preceded by an even number of backslashes) split a table row. */
function unescapedPipes(s: string): number {
  return (s.match(/(?<!\\)(?:\\\\)*\|/g) ?? []).length
}

describe('oss-sync-watch md cell (codeql 905254)', () => {
  it('escapes backslashes first, so a pre-escaped pipe cannot break out of the cell', () => {
    const hostile = 'a\\| b | c\\\\| d\\\r\ne|'
    const out = md(hostile)
    expect(out).toBe('a\\\\\\| b \\| c\\\\\\\\\\| d\\\\ e\\|')
    expect(unescapedPipes(out)).toBe(0)
  })

  it('leaves text without a backslash exactly as before', () => {
    expect(md('js/sql-injection in src/a.ts:12')).toBe('js/sql-injection in src/a.ts:12')
    expect(md('a | b\nc')).toBe('a \\| b c')
    expect(md(null)).toBe('')
  })
})
