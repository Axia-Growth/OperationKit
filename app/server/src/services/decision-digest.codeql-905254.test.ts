// CodeQL js/incomplete-sanitization (obj 905254): a markdown table cell must
// escape the backslash before the pipe, or an input `\|` still ends the cell.
import { describe, it, expect, vi } from 'vitest'
import os from 'os'
import path from 'path'

// The routine path imports the terminal bridge; no terminal is used here.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

process.env.DB_PATH = path.join(os.tmpdir(), `cc-decision-digest-codeql-905254-${process.pid}-${Date.now()}.db`)
process.env.ALERTS_ENABLED = 'false'

const { cell } = await import('./decision-digest.js')

/** Pipes that are NOT escaped (preceded by an even number of backslashes) split a table row. */
function unescapedPipes(s: string): number {
  return (s.match(/(?<!\\)(?:\\\\)*\|/g) ?? []).length
}

describe('decision-digest cell (codeql 905254)', () => {
  it('escapes backslashes first, so a pre-escaped pipe cannot break out of the cell', () => {
    const out = cell('a\\| b | c\\\\| d\\\ne|')
    expect(out).toBe('a\\\\\\| b \\| c\\\\\\\\\\| d\\\\ e\\|')
    expect(unescapedPipes(out)).toBe(0)
  })

  it('leaves text without a backslash exactly as before', () => {
    expect(cell('ship the fix')).toBe('ship the fix')
    expect(cell(' a | b\n c ')).toBe('a \\| b c')
    expect(cell(null)).toBe('—')
  })
})
