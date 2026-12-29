import { describe, it, expect } from 'vitest'
import { normalizeProjectText } from './project-ref.js'

// CodeQL js/polynomial-redos: the trailing-slash trim used to be a regex that
// re-scanned a long run of `/` from every position in it.
describe('normalizeProjectText on hostile input (codeql 905254)', () => {
  it('a 100k run of slashes inside the text is handled in linear time', () => {
    const hostile = 'a' + '/'.repeat(100_000) + 'B.git'
    const t0 = performance.now()
    const out = normalizeProjectText(hostile)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(out).toBe('b')
  })

  it('ordinary project text normalizes exactly as before', () => {
    expect(normalizeProjectText('  Acme/Site.git  ')).toBe('site')
    expect(normalizeProjectText('https://github.com/acme/API///')).toBe('api')
    expect(normalizeProjectText('site')).toBe('site')
    expect(normalizeProjectText('acme/site.git/')).toBe('site')
    expect(normalizeProjectText('///')).toBe('')
  })
})
