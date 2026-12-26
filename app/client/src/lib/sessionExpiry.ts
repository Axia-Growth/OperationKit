/**
 * Expired sign-in sessions (obj 904809).
 *
 * Behind Cloudflare Access, an `/api/*` path that is not on the Access bypass
 * list (e.g. `/api/decisions/...`) answers a tab whose Access session ran out
 * with a 302 to `<team>.cloudflareaccess.com`. `fetch()` follows it cross-origin,
 * CORS blocks the login page, and the browser throws a bare TypeError
 * ("Failed to fetch" / "Load failed"). The person saw that raw text under the
 * pinned buttons of the decision pop-up and nothing else happened.
 *
 * This module tells that case apart from being offline: it re-asks the SAME url
 * with `HEAD` and `redirect: 'manual'`, so a redirect comes back as an
 * `opaqueredirect` response instead of a cross-origin hop. It also keeps one
 * app-wide "your session expired" flag that a banner reads, and checks the
 * session when a tab becomes visible again so the prompt shows before a click.
 */
import { useSyncExternalStore } from 'react'

export const SESSION_EXPIRED_MESSAGE = 'Your sign-in session expired. Refresh to sign back in.'
export { NETWORK_ERROR_MESSAGE as OFFLINE_MESSAGE } from './format'

/** What a failed request turned out to be. */
export type FailureKind = 'session_expired' | 'offline' | 'reachable'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** A redirect we were not allowed to follow: an Access (or other) sign-in hop. */
export function isSignInRedirect(res: Pick<Response, 'type' | 'status'>): boolean {
  return res?.type === 'opaqueredirect' || (res?.status >= 300 && res?.status < 400)
}

/** An HTML page where the API should have answered JSON: a sign-in page served in its place. */
export function isHtmlLoginPage(res: Pick<Response, 'headers' | 'status'>): boolean {
  if (res.status === 204) return false
  const type = (typeof res.headers?.get === 'function' ? res.headers.get('content-type') : null) ?? ''
  return /text\/html/i.test(type)
}

/**
 * After `fetch` itself threw: ask the same url again with HEAD and no
 * redirect-following. A redirect = the sign-in session expired; any other
 * answer = the server is reachable (a passing network blip); a throw = offline.
 */
export async function classifyFetchFailure(
  url: string,
  opts: { fetchImpl?: FetchLike; online?: boolean; timeoutMs?: number } = {},
): Promise<FailureKind> {
  const online = opts.online ?? (typeof navigator === 'undefined' ? true : navigator.onLine !== false)
  if (!online) return 'offline'
  const f: FetchLike | undefined = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!f) return 'offline'
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 5000) : null
  try {
    const res = await f(url, { method: 'HEAD', credentials: 'include', redirect: 'manual', cache: 'no-store', signal: ctrl?.signal })
    return isSignInRedirect(res) ? 'session_expired' : 'reachable'
  } catch {
    return 'offline'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── The app-wide flag ────────────────────────────────────────────────────────

let expired = false
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

export function isSessionExpired(): boolean {
  return expired
}

export function markSessionExpired(): void {
  if (expired) return
  expired = true
  emit()
}

export function clearSessionExpired(): void {
  if (!expired) return
  expired = false
  emit()
}

export function subscribeSessionExpired(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function useSessionExpired(): boolean {
  return useSyncExternalStore(subscribeSessionExpired, isSessionExpired, () => false)
}

/**
 * A path behind Access (NOT on `install/api-bypass-paths.conf`), cheap to ask:
 * the Needs you count. Bypassed paths like `/api/health` or `/api/auth/me`
 * would answer even when the Access session is gone.
 */
export const SESSION_PROBE_PATH = '/api/decisions/queue/count'

/**
 * Check the session when the tab comes back into view (at most once a minute),
 * so the "sign in again" prompt is up before the person clicks anything.
 * A 401 (the app's own sign-in ran out) counts as expired too.
 */
export function startSessionWatch(
  win: Window = window,
  opts: { fetchImpl?: FetchLike; minGapMs?: number } = {},
): () => void {
  const minGap = opts.minGapMs ?? 60_000
  let last = 0
  let running = false
  const check = async () => {
    if (running || expired) return
    const now = Date.now()
    if (now - last < minGap) return
    last = now
    running = true
    try {
      const f: FetchLike = opts.fetchImpl ?? ((u, i) => win.fetch(u, i))
      const res = await f(SESSION_PROBE_PATH, { method: 'HEAD', credentials: 'include', redirect: 'manual', cache: 'no-store' })
      if (isSignInRedirect(res) || res.status === 401) markSessionExpired()
    } catch {
      // Offline: nothing to say until the person tries something.
    } finally {
      running = false
    }
  }
  const onVisible = () => { if (win.document.visibilityState === 'visible') void check() }
  win.document.addEventListener('visibilitychange', onVisible)
  win.addEventListener('focus', onVisible)
  return () => {
    win.document.removeEventListener('visibilitychange', onVisible)
    win.removeEventListener('focus', onVisible)
  }
}

/** Reset for tests. */
export function __resetSessionExpiryForTests(): void {
  expired = false
  listeners.clear()
}
