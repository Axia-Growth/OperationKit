import { describe, it, expect, vi } from 'vitest'

// The parser is pure; the terminal module its file pulls in is not needed here.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no terminal in this test') } }))

import { parseTrialRepos } from './trial-merge-rule.js'

// CodeQL js/polynomial-redos: the trailing-slash trim used to be a regex that
// re-scanned a long run of `/` from every position in it.
describe('parseTrialRepos on hostile input (codeql 905254)', () => {
  it('a 100k run of slashes inside one entry is handled in linear time', () => {
    const hostile = 'a' + '/'.repeat(100_000) + 'a'
    const t0 = performance.now()
    const out = parseTrialRepos(`${hostile}, acme/site`)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(out).toEqual(['acme/site'])
  })

  it('ordinary lists parse exactly as before', () => {
    expect(parseTrialRepos('Acme/Site\nhttps://github.com/acme/api.git, acme/docs/// ; bad entry/')).toEqual(['acme/site', 'acme/api', 'acme/docs'])
    expect(parseTrialRepos('acme/site.git/')).toEqual(['acme/site.git'])
    expect(parseTrialRepos('///')).toEqual([])
    expect(parseTrialRepos(null)).toEqual([])
  })
})
