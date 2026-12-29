import { describe, it, expect } from 'vitest'
import { toFieldKey } from './secret-entry'

// CodeQL js/polynomial-redos: the trailing-underscore trim used to be a regex that
// re-scanned a long run of `_` from every position in it.
describe('toFieldKey on hostile input (codeql 905254)', () => {
  it('a 100k run of underscores inside a name is trimmed in linear time', () => {
    const hostile = 'A' + '_'.repeat(100_000) + 'A'
    const t0 = performance.now()
    const key = toFieldKey(hostile)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(key).toBe('A' + '_'.repeat(23))
  })

  it('ordinary field names give the same key as before', () => {
    expect(toFieldKey('api key')).toBe('API_KEY')
    expect(toFieldKey('Password')).toBe('PASSWORD')
    expect(toFieldKey('  2fa seed!! ')).toBe('FA_SEED')
    expect(toFieldKey('token___')).toBe('TOKEN')
    expect(toFieldKey('___')).toBe('')
    expect(toFieldKey('a very long field name that goes past the cap')).toBe('A_VERY_LONG_FIELD_NAME_T')
  })
})
