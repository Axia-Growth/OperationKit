import { describe, it, expect } from 'vitest'
import { parseLocalizeOptions } from './install-slugs.js'

// CodeQL js/polynomial-redos: the trailing-slash trim used to be a regex that
// re-scanned a long run of `/` from every position in it.
describe('parseLocalizeOptions on hostile input (codeql 905254)', () => {
  it('a 100k run of slashes inside knowledge_folder is refused in linear time', () => {
    const hostile = 'a' + '/'.repeat(100_000) + 'a'
    const t0 = performance.now()
    const out = parseLocalizeOptions({ slug: 'acme-co', knowledge_folder: hostile })
    expect(performance.now() - t0).toBeLessThan(500)
    expect(out.ok).toBe(false)
  })

  it('ordinary folders parse exactly as before', () => {
    const a = parseLocalizeOptions({ slug: 'acme-co', knowledge_folder: ' workspaces/acme/// ' })
    const b = parseLocalizeOptions({ slug: 'acme-co', knowledge_folder: 'workspaces/acme' })
    expect(a.ok).toBe(true)
    expect(a).toEqual(b)
    expect(JSON.stringify(a)).toContain('"workspaces/acme"')
    expect(parseLocalizeOptions({ slug: 'acme-co', knowledge_folder: '///' }).ok).toBe(false)
    expect(parseLocalizeOptions({ slug: 'acme-co', knowledge_folder: 'workspaces/../x/' }).ok).toBe(false)
  })
})
