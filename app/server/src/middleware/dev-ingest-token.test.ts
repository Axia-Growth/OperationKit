// extractToken (obj 902541): the Authorization parse no longer uses the
// quadratic `/^Bearer\s+(.+)$/i` regex (CodeQL js/polynomial-redos).
import { describe, it, expect } from 'vitest'
import type { Request } from 'express'
import { extractToken } from './dev-ingest-token.js'

const mk = (headers: Record<string, string | undefined>) =>
  ({ header: (n: string) => headers[n.toLowerCase()] }) as unknown as Request

describe('dev-ingest extractToken', () => {
  it('reads a Bearer token (any case, padded) exactly as before', () => {
    expect(extractToken(mk({ authorization: 'Bearer cc_ing_abc' }))).toBe('cc_ing_abc')
    expect(extractToken(mk({ authorization: '  bearer   cc_ing_abc  ' }))).toBe('cc_ing_abc')
    expect(extractToken(mk({ authorization: 'BEARER\tcc_ing_abc' }))).toBe('cc_ing_abc')
  })

  it('falls back to X-CC-Ingest-Token when Authorization is not a Bearer header', () => {
    expect(extractToken(mk({ authorization: 'Basic abc', 'x-cc-ingest-token': ' alt ' }))).toBe('alt')
    expect(extractToken(mk({ authorization: 'Bearer', 'x-cc-ingest-token': 'alt' }))).toBe('alt')
    expect(extractToken(mk({ authorization: 'Bearertok' }))).toBeNull()
    expect(extractToken(mk({}))).toBeNull()
  })

  it('stays linear on a long whitespace run before a line break (ReDoS input)', () => {
    const t0 = performance.now()
    const got = extractToken(mk({ authorization: 'Bearer' + ' '.repeat(100_000) + 'x\ny', 'x-cc-ingest-token': 'alt' }))
    expect(performance.now() - t0).toBeLessThan(200)
    expect(got).toBe('alt') // the old regex did not match either, so the fallback applied
  })
})
