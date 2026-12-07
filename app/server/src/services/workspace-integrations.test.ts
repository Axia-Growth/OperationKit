/**
 * PostHog connection check (obj 902541, CodeQL js/request-forgery): the host is
 * an allowlist entry, https only, public addresses only, and a redirect is
 * followed only to another allowlisted host. Legitimate PostHog Cloud hosts work
 * exactly as before.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { __setFetchForTests, posthogAllowedHosts, posthogTarget, validatePosthog } from './workspace-integrations.js'
import { setOutboundDnsLookupForTests } from './outbound-guard.js'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

let calls: string[] = []
function fake(route: (url: string) => Response) {
  calls = []
  __setFetchForTests(async (url: string) => { calls.push(url); return route(url) })
}

afterEach(() => {
  __setFetchForTests(null)
  setOutboundDnsLookupForTests(null)
  delete process.env.CC_POSTHOG_ALLOWED_HOSTS
})

describe('posthogTarget (allowlist)', () => {
  it.each(['https://us.i.posthog.com', 'https://eu.i.posthog.com/', 'https://app.posthog.com', 'https://US.posthog.com//'])(
    'accepts PostHog Cloud %s', host => {
      const t = posthogTarget(host)
      expect(t.ok).toBe(true)
      if (t.ok) expect(t.origin).toBe(`https://${new URL(host).host.toLowerCase()}`)
    },
  )
  it.each([
    ['plain http', 'http://us.i.posthog.com'],
    ['a host not on the list', 'https://evil.example.com'],
    ['the metadata address', 'https://169.254.169.254'],
    ['localhost', 'https://localhost:8000'],
    ['a look-alike', 'https://us.i.posthog.com.evil.example'],
    ['credentials', 'https://u:p@us.i.posthog.com'],
    ['not a URL', 'us.i.posthog.com'],
  ])('refuses %s', (_n, host) => {
    expect(posthogTarget(host).ok).toBe(false)
  })
  it('a self-hosted instance is allowed only when named in CC_POSTHOG_ALLOWED_HOSTS (exact host:port, base path kept)', () => {
    expect(posthogTarget('https://ph.corp.example:8443/posthog/').ok).toBe(false)
    process.env.CC_POSTHOG_ALLOWED_HOSTS = 'ph.corp.example:8443, *.wild.example'
    expect(posthogAllowedHosts()).toContain('ph.corp.example:8443')
    expect(posthogAllowedHosts()).not.toContain('*.wild.example')
    expect(posthogTarget('https://ph.corp.example:8443/posthog/')).toEqual({ ok: true, origin: 'https://ph.corp.example:8443', path: '/posthog' })
  })
})

describe('validatePosthog', () => {
  it('calls /decide on the allowlisted host (unchanged for PostHog Cloud)', async () => {
    fake(() => json(200, { featureFlags: {} }))
    expect(await validatePosthog('https://us.i.posthog.com/', 'phc_x')).toEqual({ ok: true })
    expect(calls).toEqual(['https://us.i.posthog.com/decide/?v=3'])
  })

  it('refuses a host off the allowlist without sending anything', async () => {
    fake(() => json(200, {}))
    const r = await validatePosthog('https://169.254.169.254', 'phc_x')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not allowed/)
    expect(calls).toEqual([])
  })

  it('does not follow a redirect to an internal or unlisted host', async () => {
    for (const loc of ['http://169.254.169.254/latest/meta-data/', 'https://10.0.0.5/decide/', 'https://evil.example.com/decide/']) {
      fake(url => (url.startsWith('https://us.i.posthog.com/') ? json(302, {}, { location: loc }) : json(200, {})))
      const r = await validatePosthog('https://us.i.posthog.com', 'phc_x')
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/redirected to a host that is not allowed/)
      expect(calls).toEqual(['https://us.i.posthog.com/decide/?v=3'])
    }
  })

  it('follows a redirect to another allowlisted PostHog host', async () => {
    fake(url => (url.startsWith('https://app.posthog.com/') ? json(308, {}, { location: 'https://us.i.posthog.com/decide/?v=3' }) : json(200, {})))
    expect(await validatePosthog('https://app.posthog.com', 'phc_x')).toEqual({ ok: true })
    expect(calls).toEqual(['https://app.posthog.com/decide/?v=3', 'https://us.i.posthog.com/decide/?v=3'])
  })

  it('stops after 3 redirects', async () => {
    fake(() => json(307, {}, { location: 'https://eu.i.posthog.com/decide/?v=3' }))
    expect((await validatePosthog('https://eu.i.posthog.com', 'phc_x')).error).toMatch(/too many/)
  })

  it('the real transport refuses an allowlisted self-hosted name that resolves to a private address', async () => {
    process.env.CC_POSTHOG_ALLOWED_HOSTS = 'ph.corp.example'
    setOutboundDnsLookupForTests(async () => [{ address: '10.0.0.9', family: 4 }])
    const r = await validatePosthog('https://ph.corp.example', 'phc_x')
    expect(r).toEqual({ ok: false, error: 'PostHog host must resolve to a public internet address' })
  })

  it('keeps the 401 / bad-key behaviour', async () => {
    fake(() => json(401, { type: 'authentication_error' }))
    expect(await validatePosthog('https://us.i.posthog.com', 'phc_bad')).toEqual({ ok: false, error: 'Invalid PostHog project API key' })
  })
})
