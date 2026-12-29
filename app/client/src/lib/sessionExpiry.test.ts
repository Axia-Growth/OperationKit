import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { api, isSessionExpiredError, requestErrorMessage } from './api'
import {
  OFFLINE_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  __resetSessionExpiryForTests,
  classifyFetchFailure,
  isSessionExpired,
  startSessionWatch,
} from './sessionExpiry'

/* obj 904809 — Behind Cloudflare Access an expired session answers an API call
   with a cross-origin 302 the browser refuses ("Failed to fetch"). The client
   must say "sign in again", never the raw text, and tell it apart from offline. */

const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() }) as unknown as Response
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const failed = () => Promise.reject(new TypeError('Failed to fetch'))

beforeEach(() => __resetSessionExpiryForTests())
afterEach(() => vi.unstubAllGlobals())

describe('classifyFetchFailure', () => {
  it('a redirect it was not allowed to follow = the sign-in session expired', async () => {
    const f = vi.fn(async () => opaqueRedirect())
    expect(await classifyFetchFailure('/api/decisions/1/decide', { fetchImpl: f, online: true })).toBe('session_expired')
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.redirect).toBe('manual')
    expect(init.method).toBe('HEAD')
  })

  it('a 302 status also counts as a sign-in redirect', async () => {
    const f = vi.fn(async () => ({ type: 'basic', status: 302, headers: new Headers() }) as unknown as Response)
    expect(await classifyFetchFailure('/api/x', { fetchImpl: f, online: true })).toBe('session_expired')
  })

  it('an answer from the server = reachable; a throw or no network = offline', async () => {
    expect(await classifyFetchFailure('/api/x', { fetchImpl: async () => json(404, {}), online: true })).toBe('reachable')
    expect(await classifyFetchFailure('/api/x', { fetchImpl: failed, online: true })).toBe('offline')
    const f = vi.fn(async () => opaqueRedirect())
    expect(await classifyFetchFailure('/api/x', { fetchImpl: f, online: false })).toBe('offline')
    expect(f).not.toHaveBeenCalled()
  })
})

describe('api request: expired session vs offline', () => {
  it('"Failed to fetch" followed by a redirect on the probe is an expired session, with the sign-in message', async () => {
    const f = vi.fn((_url: string, init?: RequestInit) => (init?.method === 'HEAD' ? Promise.resolve(opaqueRedirect()) : failed()))
    vi.stubGlobal('fetch', f)
    const err = await api.post('/decisions/7/decide', { choice: 'A' }).catch((e: Error) => e) as Error & { message: string }
    expect(isSessionExpiredError(err)).toBe(true)
    expect(err.message).toBe(SESSION_EXPIRED_MESSAGE)
    expect(requestErrorMessage(err)).toBe(SESSION_EXPIRED_MESSAGE)
    expect(requestErrorMessage(err)).not.toMatch(/failed to fetch/i)
    expect(isSessionExpired()).toBe(true)
    // The probe re-asks the same url without following the redirect.
    expect(f.mock.calls[1][0]).toBe('/api/decisions/7/decide')
    expect(f.mock.calls[1][1]?.redirect).toBe('manual')
  })

  it('offline stays a plain "could not reach the server", never the raw text and never "sign in"', async () => {
    vi.stubGlobal('fetch', vi.fn(failed))
    const err = await api.post('/decisions/7/decide', { choice: 'A' }).catch((e: Error) => e) as Error & { message: string }
    expect(isSessionExpiredError(err)).toBe(false)
    expect(requestErrorMessage(err)).toBe(OFFLINE_MESSAGE)
    expect(isSessionExpired()).toBe(false)
  })

  it('a 401 from the app is an expired session; a 401 on sign-in itself is not', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'Not authenticated' })))
    const err = await api.post('/decisions/7/decide', {}).catch((e: Error) => e) as Error & { message: string }
    expect(isSessionExpiredError(err)).toBe(true)
    expect(requestErrorMessage(err)).toBe(SESSION_EXPIRED_MESSAGE)
    const login = await api.post('/auth/login', {}).catch(e => e)
    expect(isSessionExpiredError(login)).toBe(false)
    expect(requestErrorMessage(login)).toBe('Not authenticated')
  })

  it('an HTML login page where JSON was expected is an expired session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html' } })))
    const err = await api.get('/decisions/queue/count').catch(e => e)
    expect(isSessionExpiredError(err)).toBe(true)
    expect(isSessionExpired()).toBe(true)
  })

  it('an ordinary server error keeps its own message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(409, { error: 'Already decided' })))
    const err = await api.post('/decisions/7/decide', {}).catch((e: Error) => e) as Error & { message: string }
    expect(isSessionExpiredError(err)).toBe(false)
    expect(requestErrorMessage(err)).toBe('Already decided')
  })
})

describe('startSessionWatch', () => {
  it('returning to the tab checks the session and raises the prompt before any click', async () => {
    const f = vi.fn(async () => opaqueRedirect())
    const stop = startSessionWatch(window, { fetchImpl: f, minGapMs: 0 })
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise(r => setTimeout(r, 0))
    expect(f).toHaveBeenCalledTimes(1)
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual')
    expect(isSessionExpired()).toBe(true)
    stop()
  })

  it('a live session raises nothing', async () => {
    const stop = startSessionWatch(window, { fetchImpl: async () => json(200, { count: 0 }), minGapMs: 0 })
    window.dispatchEvent(new Event('focus'))
    await new Promise(r => setTimeout(r, 0))
    expect(isSessionExpired()).toBe(false)
    stop()
  })
})
