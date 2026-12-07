// getObjectivesApiToken resolution order (obj 702304): env var wins; when unset,
// a file-based secret is read (Docker-secret style) so the token can be
// provisioned without a full container restart.
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const { getObjectivesApiToken, hasValidObjectivesToken, parseBearerToken } = await import('./objectives-token.js')

const tmpFile = path.join(os.tmpdir(), `obj-token-file-${process.pid}-${Date.now()}.secret`)

afterEach(() => {
  delete process.env.OBJECTIVES_API_TOKEN
  delete process.env.OBJECTIVES_API_TOKEN_FILE
  try { fs.unlinkSync(tmpFile) } catch { /* ignore */ }
})

describe('getObjectivesApiToken', () => {
  it('returns null when neither env nor file is set', () => {
    process.env.OBJECTIVES_API_TOKEN_FILE = path.join(os.tmpdir(), 'definitely-missing-xyz.secret')
    expect(getObjectivesApiToken()).toBeNull()
  })

  it('prefers the env var', () => {
    process.env.OBJECTIVES_API_TOKEN = '  env-wins  '
    fs.writeFileSync(tmpFile, 'file-loses')
    process.env.OBJECTIVES_API_TOKEN_FILE = tmpFile
    expect(getObjectivesApiToken()).toBe('env-wins') // trimmed
  })

  it('falls back to the file secret when env is unset', () => {
    fs.writeFileSync(tmpFile, 'from-file-secret\n')
    process.env.OBJECTIVES_API_TOKEN_FILE = tmpFile
    expect(getObjectivesApiToken()).toBe('from-file-secret') // trimmed
  })

  it('validates a Bearer header against the file secret', () => {
    fs.writeFileSync(tmpFile, 'file-tok-123')
    process.env.OBJECTIVES_API_TOKEN_FILE = tmpFile
    const mk = (auth?: string) => ({ header: (n: string) => (n.toLowerCase() === 'authorization' ? auth : undefined) }) as never
    expect(hasValidObjectivesToken(mk('Bearer file-tok-123'))).toBe(true)
    expect(hasValidObjectivesToken(mk('Bearer wrong'))).toBe(false)
    expect(hasValidObjectivesToken(mk(undefined))).toBe(false)
  })
})

// CodeQL js/polynomial-redos (obj 902541): `/^Bearer\s+(.+)$/` backtracked
// quadratically on a long whitespace run with no token after it. parseBearerToken
// is the linear replacement used by this file, dev-ingest-token, alerts and
// llm-gateway; it must return exactly what the regex's capture group held.
describe('parseBearerToken', () => {
  const OLD_I = /^Bearer\s+(.+)$/i
  const OLD_CS = /^Bearer\s+(.+)$/
  const old = (re: RegExp, h: string) => re.exec(h)?.[1] ?? null

  it('matches the old regex on ordinary headers', () => {
    for (const h of ['Bearer abc', 'bearer abc', 'BEARER  abc def ', 'Bearer\tabc', 'Bearer', 'Bearer ', 'Bearer  ',
      'Bearerabc', 'Basic abc', '', ' Bearer abc', 'Bearer abc\n', 'Bearer \nabc', 'Bearer a\rb', 'Bearer \u2028', 'Bearer  \n']) {
      expect(parseBearerToken(h), JSON.stringify(h)).toBe(old(OLD_I, h))
      expect(parseBearerToken(h, { caseSensitive: true }), JSON.stringify(h)).toBe(old(OLD_CS, h))
    }
    expect(parseBearerToken('bearer tok-1')).toBe('tok-1')
    expect(parseBearerToken('bearer tok-1', { caseSensitive: true })).toBeNull()
  })

  it('matches the old regex on 20,000 random headers', () => {
    const parts = ['Bearer', 'bearer', 'BEARER', ' ', '\t', '\n', '\r', '\u2028', '\u00a0', 'a', 'Z', '=', '.']
    let seed = 902541
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 20000; i++) {
      let h = rnd(4) === 0 ? '' : ['Bearer', 'bearer', 'BEARER'][rnd(3)]
      const len = rnd(7)
      for (let j = 0; j < len; j++) h += parts[rnd(parts.length)]
      expect(parseBearerToken(h), JSON.stringify(h)).toBe(old(OLD_I, h))
      expect(parseBearerToken(h, { caseSensitive: true }), JSON.stringify(h)).toBe(old(OLD_CS, h))
    }
  })

  it('stays linear on a long whitespace run with no token (ReDoS input)', () => {
    for (const h of ['Bearer' + ' '.repeat(100_000) + '\n', 'Bearer' + ' '.repeat(100_000) + 'x\n', 'Bearer' + '\t'.repeat(100_000)]) {
      const t0 = performance.now()
      parseBearerToken(h)
      parseBearerToken(h, { caseSensitive: true })
      expect(performance.now() - t0).toBeLessThan(200)
    }
  })

  it('hasValidObjectivesToken refuses a hostile header quickly', () => {
    process.env.OBJECTIVES_API_TOKEN = 'tok-xyz'
    const mk = (auth: string) => ({ header: (n: string) => (n.toLowerCase() === 'authorization' ? auth : undefined) }) as never
    const t0 = performance.now()
    expect(hasValidObjectivesToken(mk('Bearer' + ' '.repeat(100_000) + 'x\ny'))).toBe(false)
    expect(performance.now() - t0).toBeLessThan(200)
    expect(hasValidObjectivesToken(mk('  bearer   tok-xyz  '))).toBe(true)
  })
})
