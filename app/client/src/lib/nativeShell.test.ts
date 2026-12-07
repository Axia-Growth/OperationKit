// @vitest-environment jsdom
/**
 * iPhone app shell bridge (obj 902334): deep links and notification taps open a
 * page of THIS app and nothing else; push is never asked for unless the server
 * says it is on; outside the shell nothing happens.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  deepLinkPath,
  isNativeShell,
  nativeBridge,
  notificationPath,
  registerForPush,
  safeAppPath,
  startNativeShell,
  type CapacitorBridge,
} from './nativeShell'
import { isStandaloneApp } from './homeScreenApp'

const ORIGIN = 'https://ok.example.org'

describe('deepLinkPath', () => {
  it('maps the operationkit:// scheme to cards, loops and pages', () => {
    expect(deepLinkPath('operationkit://o/902334', ORIGIN)).toBe('/o/902334')
    expect(deepLinkPath('operationkit://card/12', ORIGIN)).toBe('/o/12')
    expect(deepLinkPath('operationkit:///o/12', ORIGIN)).toBe('/o/12')
    expect(deepLinkPath('operationkit://loops/7', ORIGIN)).toBe('/loops/7')
    expect(deepLinkPath('operationkit://loop/7', ORIGIN)).toBe('/loops/7')
    expect(deepLinkPath('operationkit://needs-you', ORIGIN)).toBe('/needs-you')
    expect(deepLinkPath('operationkit://feed', ORIGIN)).toBe('/feed')
    expect(deepLinkPath('operationkit://', ORIGIN)).toBe('/')
    expect(deepLinkPath('operationkit://open?path=%2Fsettings%2Fphone-app', ORIGIN)).toBe('/settings/phone-app')
  })

  it('opens a link to this install in place', () => {
    expect(deepLinkPath(`${ORIGIN}/o/5?tab=chat#x`, ORIGIN)).toBe('/o/5?tab=chat#x')
    expect(deepLinkPath(`${ORIGIN}/loops/3`, ORIGIN)).toBe('/loops/3')
  })

  it('refuses another host, another scheme, API routes and malformed ids', () => {
    for (const bad of [
      'https://evil.example.com/o/5',
      'http://ok.example.org/o/5',
      'javascript:alert(1)',
      'otherapp://o/5',
      'operationkit://o/abc',
      'operationkit://o/0',
      'operationkit://o/5/extra',
      'operationkit://loops/-1',
      'operationkit://needs-you/5',
      'operationkit://unknown/5',
      'operationkit://open?path=//evil.example.com',
      'operationkit://open?path=https://evil.example.com',
      'operationkit://open?path=%2Fapi%2Fpwa%2Fsignout',
      `${ORIGIN}/api/pwa/signout`,
      'not a url',
      42,
      null,
    ]) {
      expect(deepLinkPath(bad, ORIGIN), String(bad)).toBeNull()
    }
  })
})

describe('safeAppPath / notificationPath', () => {
  it('keeps only plain same-origin page paths', () => {
    expect(safeAppPath('/o/1')).toBe('/o/1')
    for (const bad of ['//evil.com', 'o/1', '/a\\b', '/a\nb', '/api/x', '/api', '', 5]) expect(safeAppPath(bad)).toBeNull()
  })

  it('reads the path the server put in the notification', () => {
    expect(notificationPath({ notification: { data: { path: '/o/9' } } })).toBe('/o/9')
    expect(notificationPath({ notification: { data: { path: 'https://evil.com' } } })).toBeNull()
    expect(notificationPath({})).toBeNull()
    expect(notificationPath(null)).toBeNull()
  })
})

type Handler = (d: unknown) => void

function fakeBridge(native = true) {
  const handlers = new Map<string, Handler>()
  const calls: Array<[string, string, Record<string, unknown> | undefined]> = []
  const replies: Record<string, unknown> = {
    'App.getLaunchUrl': { url: undefined },
    'PushNotifications.checkPermissions': { receive: 'prompt' },
    'PushNotifications.requestPermissions': { receive: 'granted' },
  }
  const cap: CapacitorBridge = {
    isNativePlatform: () => native,
    nativePromise: vi.fn(async (plugin: string, method: string, options?: Record<string, unknown>) => {
      calls.push([plugin, method, options])
      if (`${plugin}.${method}` === 'PushNotifications.register') {
        queueMicrotask(() => handlers.get('PushNotifications.registration')?.({ value: 'a1b2c3' }))
      }
      return replies[`${plugin}.${method}`]
    }),
    addListener: vi.fn((plugin: string, event: string, cb: Handler) => {
      handlers.set(`${plugin}.${event}`, cb)
      return { remove: () => { handlers.delete(`${plugin}.${event}`) } }
    }),
  }
  return { cap, handlers, calls, replies }
}

function shellWindow(cap?: CapacitorBridge, ua = 'Mozilla/5.0') {
  const w = window as Window & { Capacitor?: CapacitorBridge }
  w.Capacitor = cap
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })
  return w
}

const flush = () => new Promise(r => setTimeout(r, 0))

describe('in the shell or not', () => {
  afterEach(() => { shellWindow(undefined) })

  it('a browser is not the shell, and nothing is wired', () => {
    const win = shellWindow(undefined)
    expect(nativeBridge(win)).toBeNull()
    expect(isNativeShell(win)).toBe(false)
    const open = vi.fn()
    const stop = startNativeShell({ open, signedIn: true, win })
    stop()
    expect(open).not.toHaveBeenCalled()
  })

  it('a web bridge that is not native does not count', () => {
    const { cap } = fakeBridge(false)
    expect(nativeBridge(shellWindow(cap))).toBeNull()
  })

  it('the shell counts as a Home Screen app for keeping the sign-in', () => {
    const { cap } = fakeBridge()
    expect(isStandaloneApp(shellWindow(cap))).toBe(true)
    expect(isStandaloneApp(shellWindow(undefined, 'Mozilla/5.0 OKNativeShell/1 (iOS)'))).toBe(true)
  })
})

describe('startNativeShell', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let pushEnabled = false
  beforeEach(() => {
    pushEnabled = false
    sessionStorage.clear()
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/native-push/status') return new Response(JSON.stringify({ enabled: pushEnabled }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url === '/api/native-push/devices' && init?.method === 'POST') return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => { vi.unstubAllGlobals(); shellWindow(undefined) })

  it('opens a deep link and a tapped notification inside the app', async () => {
    const { cap, handlers } = fakeBridge()
    const open = vi.fn()
    const stop = startNativeShell({ open, signedIn: true, win: shellWindow(cap) })
    await flush()
    handlers.get('App.appUrlOpen')?.({ url: 'operationkit://o/42' })
    handlers.get('App.appUrlOpen')?.({ url: 'https://evil.example.com/o/1' })
    handlers.get('PushNotifications.pushNotificationActionPerformed')?.({ notification: { data: { path: '/loops/3' } } })
    expect(open.mock.calls.map(c => c[0])).toEqual(['/o/42', '/loops/3'])
    stop()
    expect(handlers.has('App.appUrlOpen')).toBe(false)
  })

  it('a cold-start link opens once, not again after a reload', async () => {
    const { cap, replies } = fakeBridge()
    replies['App.getLaunchUrl'] = { url: 'operationkit://loops/9' }
    const open = vi.fn()
    const first = startNativeShell({ open, signedIn: true, win: shellWindow(cap) })
    await flush()
    first()
    // A reload of the page: same launch URL, a fresh start.
    const second = startNativeShell({ open, signedIn: true, win: shellWindow(cap) })
    await flush()
    second()
    expect(open.mock.calls.map(c => c[0])).toEqual(['/loops/9'])
  })

  it('push off on the server: never asks for permission, never registers', async () => {
    const { cap, calls } = fakeBridge()
    startNativeShell({ open: vi.fn(), signedIn: true, win: shellWindow(cap) })
    await flush(); await flush()
    expect(fetchMock).toHaveBeenCalledWith('/api/native-push/status', expect.anything())
    expect(calls.filter(c => c[0] === 'PushNotifications')).toEqual([])
  })

  it('signed out: does not even ask the server about push', async () => {
    const { cap } = fakeBridge()
    startNativeShell({ open: vi.fn(), signedIn: false, win: shellWindow(cap) })
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('push on: asks once, registers, and sends the token to the server', async () => {
    pushEnabled = true
    const { cap, calls } = fakeBridge()
    startNativeShell({ open: vi.fn(), signedIn: true, win: shellWindow(cap) })
    for (let i = 0; i < 6; i++) await flush()
    expect(calls.filter(c => c[0] === 'PushNotifications').map(c => c[1])).toEqual(['checkPermissions', 'requestPermissions', 'register'])
    const post = fetchMock.mock.calls.find(c => c[0] === '/api/native-push/devices')
    expect(post).toBeTruthy()
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({ token: 'a1b2c3', platform: 'ios' })
  })
})

describe('registerForPush', () => {
  it('a person who says no is left alone', async () => {
    const { cap, replies, calls } = fakeBridge()
    replies['PushNotifications.requestPermissions'] = { receive: 'denied' }
    const post = vi.fn()
    expect(await registerForPush(cap, post)).toBe('denied')
    expect(calls.map(c => c[1])).not.toContain('register')
    expect(post).not.toHaveBeenCalled()
  })
})
