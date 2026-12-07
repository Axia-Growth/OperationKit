// @vitest-environment jsdom
/**
 * Home Screen app (obj 902333): a standalone app keeps its Cloudflare Access
 * session fresh on THIS origin and never navigates off it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  REFRESH_EVERY_MS,
  isStandaloneApp,
  signOutHomeScreenApp,
  startHomeScreenSessionKeeper,
} from './homeScreenApp'

type Call = { url: string; method: string }
let calls: Call[] = []
let refreshReply: { status: number; body: unknown } = { status: 200, body: { ok: true } }

function fakeWindow(opts: { standalone?: boolean; displayMode?: boolean } = {}) {
  const assign = vi.fn()
  const win = {
    navigator: { standalone: opts.standalone },
    matchMedia: (q: string) => ({ matches: q === '(display-mode: standalone)' && !!opts.displayMode }),
    document,
    setInterval: (fn: () => void, ms: number) => window.setInterval(fn, ms),
    clearInterval: (id: number) => window.clearInterval(id),
    location: { assign },
  } as unknown as Window
  return { win, assign }
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

beforeEach(() => {
  calls = []
  refreshReply = { status: 200, body: { ok: true } }
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET' })
    const r = url === '/api/pwa/refresh' ? refreshReply : { status: 200, body: { ok: true } }
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('isStandaloneApp', () => {
  it('iOS Home Screen (navigator.standalone) and display-mode standalone count; a browser tab does not', () => {
    expect(isStandaloneApp(fakeWindow({ standalone: true }).win)).toBe(true)
    expect(isStandaloneApp(fakeWindow({ displayMode: true }).win)).toBe(true)
    expect(isStandaloneApp(fakeWindow().win)).toBe(false)
  })
})

describe('startHomeScreenSessionKeeper', () => {
  it('does nothing in a normal browser tab', async () => {
    const stop = startHomeScreenSessionKeeper(fakeWindow().win)
    await flush()
    expect(calls).toEqual([])
    stop()
  })

  it('refreshes from the pass at launch, on a timer and when the app comes back to the foreground', async () => {
    const stop = startHomeScreenSessionKeeper(fakeWindow({ standalone: true }).win)
    await flush()
    expect(calls).toEqual([{ url: '/api/pwa/refresh', method: 'POST' }])
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS)
    expect(calls.filter(c => c.url === '/api/pwa/refresh')).toHaveLength(2)
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(calls.filter(c => c.url === '/api/pwa/refresh')).toHaveLength(3)
    stop()
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS)
    expect(calls.filter(c => c.url === '/api/pwa/refresh')).toHaveLength(3)
  })

  it('a signed-in app with no pass enrols itself once (behind Access)', async () => {
    refreshReply = { status: 401, body: { ok: false, code: 'no_pass', access_in_front: true } }
    const stop = startHomeScreenSessionKeeper(fakeWindow({ standalone: true }).win)
    await flush()
    await vi.advanceTimersByTimeAsync(REFRESH_EVERY_MS)
    expect(calls.filter(c => c.url === '/api/home-screen-app/this-device')).toEqual([{ url: '/api/home-screen-app/this-device', method: 'POST' }])
    stop()
  })

  it('no Access in front: nothing to enrol', async () => {
    refreshReply = { status: 401, body: { ok: false, code: 'no_pass', access_in_front: false } }
    const stop = startHomeScreenSessionKeeper(fakeWindow({ standalone: true }).win)
    await flush()
    expect(calls.some(c => c.url.includes('this-device'))).toBe(false)
    stop()
  })

  it('every request stays on this origin', async () => {
    refreshReply = { status: 401, body: { ok: false, code: 'no_pass', access_in_front: true } }
    const stop = startHomeScreenSessionKeeper(fakeWindow({ standalone: true }).win)
    await flush()
    for (const c of calls) expect(c.url.startsWith('/api/')).toBe(true)
    stop()
  })
})

describe('signOutHomeScreenApp', () => {
  it('drops the pass on this origin and reloads at the same-origin start page, never the Cloudflare logout', async () => {
    const { win, assign } = fakeWindow({ standalone: true })
    await signOutHomeScreenApp(win)
    expect(calls).toEqual([{ url: '/api/pwa/signout', method: 'POST' }])
    expect(assign).toHaveBeenCalledWith('/api/pwa/start')
    expect(String(assign.mock.calls[0][0])).not.toMatch(/cdn-cgi|cloudflareaccess|^https?:/)
  })
})

describe('reloadApp', () => {
  it('a browser tab reloads in place; a Home Screen app reloads through the same-origin start route, keeping its page', async () => {
    const { reloadApp } = await import('./homeScreenApp')
    const reload = vi.fn()
    const tab = { ...fakeWindow().win, location: { reload } } as unknown as Window
    reloadApp(tab)
    expect(reload).toHaveBeenCalledTimes(1)
    const { win, assign } = fakeWindow({ standalone: true })
    Object.assign(win.location, { pathname: '/o/42', search: '?tab=chat', hash: '' })
    reloadApp(win)
    expect(assign).toHaveBeenCalledWith('/api/pwa/start?next=%2Fo%2F42%3Ftab%3Dchat')
  })
})
