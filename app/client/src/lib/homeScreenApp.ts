/**
 * Home Screen app session keeping (obj 902333).
 *
 * On iPhone a Home Screen web app leaves the app (opens Safari) on any trip to
 * another origin, and Cloudflare Access signs people in on
 * `<team>.cloudflareaccess.com`. So while the app runs standalone it keeps its
 * Access session fresh from its device pass, on THIS origin
 * (`POST /api/pwa/refresh`, server: routes/home-screen-app.ts), and enrols
 * itself for a pass the first time it is signed in. A normal browser tab does
 * none of this: it can go to Cloudflare and back without losing anything.
 */
import { api, ApiError } from './api'
import { isNativeShell } from './nativeShell'

/** How often a running Home Screen app reopens its Access session. Well under any Access session length. */
export const REFRESH_EVERY_MS = 20 * 60 * 1000
export const PWA_START_PATH = '/api/pwa/start'

/**
 * True when the app runs from the Home Screen (iOS `navigator.standalone`, or
 * display-mode standalone) or inside the iPhone app shell (obj 902334), which
 * has the same one-origin rule and keeps its sign-in the same way.
 */
export function isStandaloneApp(win: Window | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win) return false
  if (isNativeShell(win)) return true
  if ((win.navigator as Navigator & { standalone?: boolean }).standalone === true) return true
  return typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches
}

export type RefreshResult = 'ok' | 'no_pass' | 'failed'

/** Reopen this device's Access + app session from its pass. Never throws. */
export async function refreshHomeScreenSession(): Promise<{ result: RefreshResult; accessInFront: boolean }> {
  try {
    await api.post('/pwa/refresh')
    return { result: 'ok', accessInFront: true }
  } catch (err) {
    const body = err instanceof ApiError ? (err.body as { code?: string; access_in_front?: boolean } | null) : null
    if (body?.code === 'no_pass') return { result: 'no_pass', accessInFront: body.access_in_front !== false }
    return { result: 'failed', accessInFront: true }
  }
}

/** The signed-in Home Screen app asks for its own pass. False when the server says no (that is fine). */
export async function enrolThisDevice(): Promise<boolean> {
  try {
    await api.post('/home-screen-app/this-device')
    return true
  } catch {
    return false
  }
}

/**
 * Keep a signed-in standalone app signed in: refresh now (enrolling on the
 * first run), then every REFRESH_EVERY_MS and whenever it comes back to the
 * foreground. Returns a stop function. No-op outside a Home Screen app.
 */
export function startHomeScreenSessionKeeper(win: Window = window): () => void {
  if (!isStandaloneApp(win)) return () => {}
  let stopped = false
  let enrolTried = false
  const tick = async () => {
    if (stopped) return
    const r = await refreshHomeScreenSession()
    if (r.result === 'no_pass' && r.accessInFront && !enrolTried) {
      enrolTried = true
      await enrolThisDevice()
    }
  }
  const onVisible = () => { if (win.document.visibilityState === 'visible') void tick() }
  const timer = win.setInterval(() => { void tick() }, REFRESH_EVERY_MS)
  win.document.addEventListener('visibilitychange', onVisible)
  void tick()
  return () => {
    stopped = true
    win.clearInterval(timer)
    win.document.removeEventListener('visibilitychange', onVisible)
  }
}

/**
 * Reload the page. In a Home Screen app the reload goes through the same-origin
 * start route first, so an Access session that ran out is reopened here rather
 * than bounced to Cloudflare (which would drop the app into Safari).
 */
export function reloadApp(win: Window = window): void {
  if (!isStandaloneApp(win)) { win.location.reload(); return }
  const here = `${win.location.pathname}${win.location.search}${win.location.hash}`
  win.location.assign(`${PWA_START_PATH}?next=${encodeURIComponent(here)}`)
}

/**
 * Sign this Home Screen app out: it forgets its pass, its app session and its
 * Access cookie, then reloads at the same-origin start page (the Connect page).
 * Never the Cloudflare logout page: that is on another origin.
 */
export async function signOutHomeScreenApp(win: Window = window): Promise<void> {
  try { await api.post('/pwa/signout') } catch { /* still leave */ }
  win.location.assign(PWA_START_PATH)
}
