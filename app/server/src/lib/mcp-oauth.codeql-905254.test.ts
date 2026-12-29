/**
 * js/polynomial-redos (obj 905254): the `resource` comparison strips trailing
 * slashes. The old `/\/+$/` backtracks quadratically on a long run of '/' that
 * does not reach the end of the string; the replacement is a linear scan.
 */
import { describe, it, expect } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-mcp-oauth-codeql-${process.pid}-${Date.now()}.db`)
const { stripTrailingSlashes } = await import('./mcp-oauth.js')

describe('stripTrailingSlashes (codeql 905254)', () => {
  it('handles a pathological run of slashes in linear time', () => {
    const hostile = `https://x.example${'/'.repeat(200_000)}a`
    const t0 = performance.now()
    for (let i = 0; i < 20; i++) expect(stripTrailingSlashes(hostile)).toBe(hostile)
    expect(stripTrailingSlashes('/'.repeat(200_000))).toBe('')
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it('gives the same result as the old regex for ordinary input', () => {
    for (const s of ['', '/', '//', 'a', 'a/', 'a//', 'https://cc.example.com/api/mcp', 'https://cc.example.com/api/mcp/', 'https://cc.example.com/api/mcp///', '/a/b/', 'a/ ', 'a/\n', '//a//b//']) {
      expect(stripTrailingSlashes(s)).toBe(s.replace(/\/+$/, ''))
    }
  })
})
