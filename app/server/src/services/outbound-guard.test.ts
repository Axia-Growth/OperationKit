/**
 * Outbound guard (obj 902541): the allowlist → host-to-dial rule, the
 * resolved-address check and the guarded transport used by the secrets broker
 * and the PostHog connection check (CodeQL js/request-forgery).
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  allowlistedHost, BlockedUrlError, guardedFetch, outboundHostRefusal, setOutboundDnsLookupForTests, trimTrailingSlashes,
} from './outbound-guard.js'

const answer = (...ips: string[]) => async () => ips.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))

afterEach(() => setOutboundDnsLookupForTests(null))

describe('allowlistedHost', () => {
  const entries = ['api.example.example', '*.supabase.co', '1.2.3.4']
  it('returns the exact entry, lower-cased input, trailing dot ignored', () => {
    expect(allowlistedHost('api.example.example', entries)).toBe('api.example.example')
    expect(allowlistedHost('API.Example.Example.', entries)).toBe('api.example.example')
    expect(allowlistedHost('1.2.3.4', entries)).toBe('1.2.3.4')
  })
  it('admits DNS labels under a *. entry and builds the host from the entry suffix', () => {
    expect(allowlistedHost('abc.supabase.co', entries)).toBe('abc.supabase.co')
    expect(allowlistedHost('a.b-c.supabase.co', entries)).toBe('a.b-c.supabase.co')
  })
  it.each([
    ['not listed', 'evil.example.com'],
    ['a look-alike suffix', 'evilsupabase.co'],
    ['the apex of a *. entry', 'supabase.co'],
    ['an empty label', '.supabase.co'],
    ['a non-label character', 'a%2f.supabase.co'],
    ['a different IP', '1.2.3.5'],
  ])('refuses %s', (_n, host) => {
    expect(allowlistedHost(host, entries)).toBeNull()
  })
})

describe('outboundHostRefusal (resolved-address check)', () => {
  it('allows a name whose every answer is public', async () => {
    setOutboundDnsLookupForTests(answer('93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'))
    expect(await outboundHostRefusal('api.example.com')).toBeNull()
  })
  it('allows a public IP literal without DNS', async () => {
    setOutboundDnsLookupForTests(async () => { throw new Error('must not resolve') })
    expect(await outboundHostRefusal('8.8.8.8')).toBeNull()
  })
  it.each([
    ['private', ['10.0.0.5']],
    ['loopback', ['127.0.0.1']],
    ['link-local metadata', ['169.254.169.254']],
    ['CGNAT', ['100.100.100.200']],
    ['IPv6 loopback', ['::1']],
    ['IPv6 unique-local (AWS IMDS v6)', ['fd00:ec2::254']],
    ['IPv4-mapped loopback', ['::ffff:127.0.0.1']],
    ['one private answer mixed with a public one', ['93.184.215.14', '192.168.1.10']],
    ['no answers', []],
  ])('refuses a name that resolves to %s', async (_n, ips) => {
    setOutboundDnsLookupForTests(answer(...(ips as string[])))
    expect(await outboundHostRefusal('looks-public.example.com')).toMatch(/did not resolve to a public address/)
  })
  it('refuses when DNS fails', async () => {
    setOutboundDnsLookupForTests(async () => { throw new Error('ENOTFOUND') })
    expect(await outboundHostRefusal('nope.example.com')).toMatch(/did not resolve/)
  })
  it.each(['169.254.169.254', '10.1.2.3', '127.0.0.1', '[::1]', 'localhost', 'metadata.google.internal', 'svc.internal', '2852039166'])(
    'refuses %s without asking DNS', async host => {
      setOutboundDnsLookupForTests(async () => { throw new Error('must not resolve') })
      expect(await outboundHostRefusal(host)).toMatch(/not (on the public internet|a public address)/)
    },
  )
})

describe('guardedFetch', () => {
  it('rejects with BlockedUrlError before any connection when the name resolves to an internal address', async () => {
    setOutboundDnsLookupForTests(answer('169.254.169.254'))
    await expect(guardedFetch()('https://rebinds.example.com/x')).rejects.toBeInstanceOf(BlockedUrlError)
  })
  it('rejects a loopback literal even under NODE_ENV=test (loopback is never allowed here)', async () => {
    expect(process.env.NODE_ENV).toBe('test')
    await expect(guardedFetch()('https://127.0.0.1/x')).rejects.toBeInstanceOf(BlockedUrlError)
  })
})

describe('trimTrailingSlashes', () => {
  it('matches the old /\\/+$/ replace on ordinary input', () => {
    for (const s of ['', '/', 'https://a.example', 'https://a.example/', 'https://a.example///', '/x/y//', 'a/b']) {
      expect(trimTrailingSlashes(s)).toBe(s.replace(/\/+$/, ''))
    }
  })
  it('stays linear on a long run of slashes followed by a non-slash', () => {
    const hostile = '/'.repeat(100_000) + 'x'
    const t0 = Date.now()
    expect(trimTrailingSlashes(hostile)).toBe(hostile)
    expect(Date.now() - t0).toBeLessThan(200)
  })
})
