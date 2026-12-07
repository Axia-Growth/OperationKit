/**
 * The iPhone app shell (obj 902334, `mobile/` in the repo).
 *
 * The native app is a Capacitor shell that opens THIS web app from the live
 * site; it bundles none of it. So the web app talks to the shell only through
 * the bridge Capacitor injects into the page (`window.Capacitor`), calling
 * native plugins by name (`nativePromise`, `addListener`). There is no
 * `@capacitor/*` package in the client bundle, and outside the shell every
 * function here is a no-op.
 *
 * What the shell adds:
 *   - deep links: `operationkit://o/123`, `operationkit://loops/7`,
 *     `operationkit://needs-you`, or a link to a page of this install, open that
 *     page INSIDE the app (`deepLinkPath`);
 *   - push for Needs-you decisions: registered only when the server says push
 *     is on (`GET /api/native-push/status`), which needs a signed build and an
 *     APNs key. Until then the app never asks for notification permission.
 *     A tap on a notification opens the path the server put in it.
 *   - session keeping: it counts as a Home Screen app (lib/homeScreenApp.ts), so
 *     it keeps its sign-in on this origin from the device pass.
 */
import { api } from './api'
import { loopRoute, NEEDS_YOU_ROUTE, FEED_ROUTE } from './routes'

/** The custom URL scheme registered in mobile/ios/App/App/Info.plist. */
export const APP_URL_SCHEME = 'operationkit'
/** Appended to the user agent by the shell (mobile/scripts/shell-config.cjs). */
export const NATIVE_UA_MARKER = 'OKNativeShell/'

interface Listener { remove: () => void | Promise<void> }

/** The slice of Capacitor's injected bridge this file uses. */
export interface CapacitorBridge {
  isNativePlatform?: () => boolean
  getPlatform?: () => string
  isPluginAvailable?: (name: string) => boolean
  nativePromise?: (plugin: string, method: string, options?: Record<string, unknown>) => Promise<unknown>
  addListener?: (plugin: string, event: string, cb: (data: unknown) => void) => Listener | Promise<Listener>
}

type ShellWindow = Window & { Capacitor?: CapacitorBridge }

/** The bridge, only when this page runs inside the native app. */
export function nativeBridge(win: Window | undefined = typeof window === 'undefined' ? undefined : window): CapacitorBridge | null {
  const cap = (win as ShellWindow | undefined)?.Capacitor
  if (!cap || typeof cap.isNativePlatform !== 'function') return null
  try {
    return cap.isNativePlatform() ? cap : null
  } catch {
    return null
  }
}

/** True inside the iPhone app (the bridge, or the shell's user-agent marker before the bridge is up). */
export function isNativeShell(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win) return false
  if (nativeBridge(win)) return true
  return (win.navigator?.userAgent ?? '').includes(NATIVE_UA_MARKER)
}

/**
 * A path on this origin the app may open: one leading slash, never `//host`, a
 * scheme, a backslash or a line break, and never an `/api/` route (a deep link
 * opens a page, not an endpoint). Same rule as the server's sameOriginPath.
 */
export function safeAppPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > 500) return null
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\r\n\t]/.test(path)) return null
  if (path === '/api' || path.startsWith('/api/')) return null
  return path
}

const ID = /^[1-9]\d{0,9}$/

/**
 * Turn a URL the app was opened with into a page of this app, or null.
 *   operationkit://o/123  · operationkit://card/123      → /o/123
 *   operationkit://loops/7 · operationkit://loop/7        → /loops/7
 *   operationkit://needs-you                              → /needs-you
 *   operationkit://feed                                   → /feed
 *   operationkit://open?path=/settings/phone-app          → /settings/phone-app
 *   https://<this host>/o/123?x=1                         → /o/123?x=1
 * Anything else (another host, another scheme, a malformed id) → null.
 */
export function deepLinkPath(raw: unknown, appOrigin: string): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    let origin: string
    try {
      origin = new URL(appOrigin).origin
    } catch {
      return null
    }
    if (url.origin !== origin) return null
    return safeAppPath(`${url.pathname}${url.search}${url.hash}`)
  }
  if (url.protocol !== `${APP_URL_SCHEME}:`) return null
  // operationkit://o/123 parses with host "o" and path "/123"; operationkit:///o/123 with an empty host.
  const parts = [url.hostname, ...url.pathname.split('/')].filter(Boolean).map(p => decodeURIComponent(p))
  const [kind, id, ...rest] = parts
  if (!kind) return '/'
  if (rest.length) return null
  switch (kind.toLowerCase()) {
    case 'o':
    case 'card':
      return id && ID.test(id) ? `/o/${id}` : null
    case 'loops':
    case 'loop':
      return id && ID.test(id) ? loopRoute(Number(id)) : null
    case 'needs-you':
      return id ? null : NEEDS_YOU_ROUTE
    case 'feed':
      return id ? null : FEED_ROUTE
    case 'open':
      return id ? null : safeAppPath(url.searchParams.get('path'))
    default:
      return null
  }
}

/** The page a tapped notification opens: the server puts it in `data.path`. */
export function notificationPath(action: unknown): string | null {
  const data = (action as { notification?: { data?: { path?: unknown } } } | null)?.notification?.data
  return safeAppPath(data?.path)
}

async function listen(cap: CapacitorBridge, plugin: string, event: string, cb: (data: unknown) => void): Promise<Listener | null> {
  if (typeof cap.addListener !== 'function') return null
  try {
    return await cap.addListener(plugin, event, cb)
  } catch {
    return null
  }
}

async function call(cap: CapacitorBridge, plugin: string, method: string, options?: Record<string, unknown>): Promise<unknown> {
  if (typeof cap.nativePromise !== 'function') throw new Error('no native bridge')
  return cap.nativePromise(plugin, method, options ?? {})
}

export interface PushStatus { enabled: boolean; reason?: string }

/** Is push on for this install? False on any error: the app never prompts unless the server says so. */
export async function fetchPushStatus(): Promise<PushStatus> {
  try {
    const s = await api.get<PushStatus>('/native-push/status')
    return { enabled: s?.enabled === true, reason: s?.reason }
  } catch {
    return { enabled: false, reason: 'unreachable' }
  }
}

/**
 * Ask for notification permission and register this phone for Needs-you pushes.
 * Runs only when the server said push is on. Returns what happened, never throws.
 */
export async function registerForPush(cap: CapacitorBridge, post: (token: string) => Promise<void>): Promise<'registered' | 'denied' | 'failed'> {
  let tokenListener: Listener | null = null
  let errorListener: Listener | null = null
  try {
    const perm = (await call(cap, 'PushNotifications', 'checkPermissions')) as { receive?: string }
    let receive = perm?.receive
    if (receive === 'prompt' || receive === 'prompt-with-rationale') {
      receive = ((await call(cap, 'PushNotifications', 'requestPermissions')) as { receive?: string })?.receive
    }
    if (receive !== 'granted') return 'denied'
    const token = await new Promise<string>((resolve, reject) => {
      void listen(cap, 'PushNotifications', 'registration', d => {
        const value = (d as { value?: unknown })?.value
        if (typeof value === 'string' && value) resolve(value)
        else reject(new Error('empty token'))
      }).then(l => { tokenListener = l })
      void listen(cap, 'PushNotifications', 'registrationError', () => reject(new Error('registration failed')))
        .then(l => { errorListener = l })
      call(cap, 'PushNotifications', 'register').catch(reject)
    })
    await post(token)
    return 'registered'
  } catch {
    return 'failed'
  } finally {
    void (tokenListener as Listener | null)?.remove()
    void (errorListener as Listener | null)?.remove()
  }
}

const LAUNCH_URL_KEY = 'ok-native-launch-url'

function safeSession(win: Window, key: string, value?: string): string | null {
  try {
    if (value === undefined) return win.sessionStorage.getItem(key)
    win.sessionStorage.setItem(key, value)
  } catch { /* storage off: worst case a launch link opens twice */ }
  return null
}

export interface NativeShellOptions {
  /** Open a page inside the app (react-router navigate when signed in). */
  open: (path: string) => void
  /** Push registration needs a signed-in person; deep links do not. */
  signedIn: boolean
  win?: Window
}

/**
 * Wire the shell: deep links (cold start and while running), notification taps,
 * the shell's resize signal and, when the server has push on, registration.
 * Returns a stop function. A no-op outside the iPhone app.
 */
export function startNativeShell(opts: NativeShellOptions): () => void {
  const win = opts.win ?? window
  const cap = nativeBridge(win)
  if (!cap) return () => {}
  const origin = win.location.origin
  const listeners: Array<Listener | null> = []
  let stopped = false
  const go = (path: string | null) => { if (path && !stopped) opts.open(path) }

  void listen(cap, 'App', 'appUrlOpen', d => go(deepLinkPath((d as { url?: unknown })?.url, origin))).then(l => listeners.push(l))
  // A cold start from a link: open it once per launch URL, not again on every reload.
  void call(cap, 'App', 'getLaunchUrl')
    .then(r => {
      const url = (r as { url?: unknown } | null)?.url
      if (typeof url !== 'string' || !url) return
      const seen = safeSession(win, LAUNCH_URL_KEY)
      if (seen === url) return
      safeSession(win, LAUNCH_URL_KEY, url)
      go(deepLinkPath(url, origin))
    })
    .catch(() => {})
  void listen(cap, 'PushNotifications', 'pushNotificationActionPerformed', a => go(notificationPath(a))).then(l => listeners.push(l))

  // The shell tells the page after a fold, unfold or rotation (CapacitorView.swift).
  // matchMedia listeners already fire; this nudges anything that measured on `resize`.
  const onNativeResize = () => win.dispatchEvent(new Event('resize'))
  win.addEventListener('ok-native-resize', onNativeResize)

  if (opts.signedIn) {
    void fetchPushStatus().then(s => {
      if (!s.enabled || stopped) return
      return registerForPush(cap, async token => {
        await api.post('/native-push/devices', { token, platform: 'ios' })
      })
    })
  }

  return () => {
    stopped = true
    win.removeEventListener('ok-native-resize', onNativeResize)
    for (const l of listeners) void l?.remove()
  }
}
