// CodeQL js/incomplete-sanitization (obj 905254): a markdown table cell must
// escape the backslash before the pipe, or an input `\|` still ends the cell.
import { describe, it, expect, vi } from 'vitest'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const { cell } = await import('./decision-trust-streaks.js')

/** Pipes that are NOT escaped (preceded by an even number of backslashes) split a table row. */
function unescapedPipes(s: string): number {
  return (s.match(/(?<!\\)(?:\\\\)*\|/g) ?? []).length
}

describe('decision-trust-streaks cell (codeql 905254)', () => {
  it('escapes backslashes first, so a pre-escaped pipe cannot break out of the cell', () => {
    const out = cell('a\\| b | c\\\\| d\\\ne|')
    expect(out).toBe('a\\\\\\| b \\| c\\\\\\\\\\| d\\\\ e\\|')
    expect(unescapedPipes(out)).toBe(0)
  })

  it('leaves text without a backslash exactly as before', () => {
    expect(cell('code-review')).toBe('code-review')
    expect(cell(' a | b\n c ')).toBe('a \\| b c')
    expect(cell(null)).toBe('—')
    expect(cell('   ')).toBe('—')
  })
})
