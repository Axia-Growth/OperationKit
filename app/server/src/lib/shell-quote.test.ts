import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import { shellQuote } from './shell-quote.js'

function bashAvailable(): boolean {
  try { execFileSync('bash', ['-c', 'true'], { stdio: 'ignore' }); return true } catch { return false }
}

describe('shellQuote', () => {
  it('wraps a plain value in single quotes', () => {
    expect(shellQuote('abc')).toBe(`'abc'`)
    expect(shellQuote('')).toBe(`''`)
  })

  it('leaves $, backticks, $(...) and backslashes untouched inside the quotes', () => {
    expect(shellQuote('Tr0ub4dor$3x!')).toBe(`'Tr0ub4dor$3x!'`)
    expect(shellQuote('x$(echo RAN)y')).toBe(`'x$(echo RAN)y'`)
    expect(shellQuote('a`b`c')).toBe(`'a\`b\`c'`)
    expect(shellQuote('C:\\path\\n')).toBe(`'C:\\path\\n'`)
  })

  it('escapes embedded single quotes by closing and reopening the quote', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`)
  })

  it.skipIf(!bashAvailable())('round-trips every value through a real bash export block', () => {
    const env = {
      DB_PASSWORD: 'Tr0ub4dor$3x!',
      SUBST: 'x$(echo RAN)y',
      TICKS: 'a`uname`b',
      PEM: '-----BEGIN KEY-----\nline1\nline2\n-----END KEY-----',
      QUOTE: `it's "quoted"`,
      EMPTY: '',
    }
    const script = [
      ...Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}`),
      `printf '%s\\x1f' "$DB_PASSWORD" "$SUBST" "$TICKS" "$PEM" "$QUOTE" "$EMPTY"`,
    ].join('\n')
    const out = execFileSync('bash', ['-c', script], { env: {} }).toString('utf8').split('\x1f')
    expect(out.slice(0, 6)).toEqual(Object.values(env))
  })
})
