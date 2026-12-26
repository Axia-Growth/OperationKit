// Centralized API client with auth, error handling, and typed responses
import { actionErrorMessage, NETWORK_ERROR_MESSAGE as OFFLINE_MESSAGE } from './format'
import { SESSION_EXPIRED_MESSAGE, classifyFetchFailure, isHtmlLoginPage, markSessionExpired } from './sessionExpiry'

const BASE = '/api'

class ApiError extends Error {
  /** The sign-in session ran out (Access redirect, a login page, or the app's own 401). Obj 904809. */
  public sessionExpired = false
  /** fetch() itself failed and the server could not be reached. */
  public offline = false
  constructor(public status: number, public body: unknown, message: string, public timedOut = false) {
    super(message)
  }
}

/** True when the request failed because the person's sign-in session expired (obj 904809). */
export function isSessionExpiredError(e: unknown): boolean {
  return e instanceof ApiError && e.sessionExpired
}

/**
 * The words to show for a failed request: the sign-in prompt for an expired
 * session, the plain "could not reach the server" for a network failure (never
 * the browser's raw "Failed to fetch"), otherwise the error's own message.
 */
export function requestErrorMessage(e: unknown, fallback = 'That did not go through'): string {
  if (isSessionExpiredError(e)) return SESSION_EXPIRED_MESSAGE
  return actionErrorMessage(e, fallback)
}

function sessionExpiredError(status: number): ApiError {
  const e = new ApiError(status, { code: 'session_expired' }, SESSION_EXPIRED_MESSAGE)
  e.sessionExpired = true
  return e
}

/** A 401 on these is a wrong password / not signed in yet, not an expired session. */
const SIGN_IN_PATHS = /^\/(auth|pwa)\//

/** True when the CLIENT gave up waiting (timeoutMs) — the server may still be working on it. */
export function isRequestTimeout(e: unknown): boolean {
  return e instanceof ApiError && e.timedOut
}

async function request<T>(path: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { timeoutMs, ...init } = options ?? {}
  const ctrl = timeoutMs ? new AbortController() : null
  const timer = timeoutMs ? setTimeout(() => ctrl!.abort(), timeoutMs) : null
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      credentials: 'include',
      headers: isFormData ? init.headers : { 'Content-Type': 'application/json', ...init.headers },
      ...init,
      signal: ctrl?.signal ?? init.signal,
    })
  } catch (err) {
    if (ctrl?.signal.aborted) {
      throw new ApiError(0, null, 'Request timed out — message not sent', true)
    }
    // Only the browser's network failure (a TypeError) is classified; anything else is rethrown as is.
    if (init.signal?.aborted || !(err instanceof TypeError)) throw err
    // obj 904809: fetch() threw. Behind Cloudflare Access an expired session is a
    // cross-origin redirect the browser refuses ("Failed to fetch"); ask the same
    // url again without following redirects to tell that apart from offline.
    const kind = await classifyFetchFailure(`${BASE}${path}`)
    if (kind === 'session_expired') {
      markSessionExpired()
      throw sessionExpiredError(0)
    }
    const e = new ApiError(0, { code: 'network' }, OFFLINE_MESSAGE)
    e.offline = true
    throw e
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (res.type === 'opaqueredirect') {
    markSessionExpired()
    throw sessionExpiredError(0)
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    const e = new ApiError(res.status, body, body?.error || `Request failed: ${res.status}`)
    if (res.status === 401 && !SIGN_IN_PATHS.test(path)) e.sessionExpired = true
    throw e
  }
  if (res.status === 204) return undefined as T
  // A sign-in page served where JSON was expected (same-origin Access login).
  if (isHtmlLoginPage(res)) {
    markSessionExpired()
    throw sessionExpiredError(res.status)
  }
  return res.json()
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown, opts?: { timeoutMs?: number }) => {
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData
    return request<T>(path, {
      method: 'POST',
      body: isFormData ? body : body ? JSON.stringify(body) : undefined,
      timeoutMs: opts?.timeoutMs,
    })
  },
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body ? JSON.stringify(body) : undefined }),
  del: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'DELETE', body: body ? JSON.stringify(body) : undefined }),
}

// ── Objective search (obj 702389) ───────────────────────────────────────────
// Consumes the server-side search endpoints (obj 702388). Both are RBAC-scoped
// and span ALL statuses (incl. done/cancelled) so the Done backlog is findable.
import type { ObjectiveStatus } from '@operationkit/shared'

// GET /api/objectives/search result row (keyword + fuzzy).
export interface ObjectiveSearchResult {
  id: number
  title: string | null
  status: ObjectiveStatus
  workspace: string
  agent_context: string | null
  updated_at: string
  score: number
  snippet: string
}

// POST /api/objectives/search/ai result row (Haiku-ranked, per-result reason).
export interface ObjectiveAiSearchResult {
  id: number
  title: string | null
  status: ObjectiveStatus
  workspace: string
  reason: string
}

// Keyword/fuzzy search. `workspace` may be a slug or 'all'.
export function searchObjectives(
  q: string,
  workspace?: string,
  limit?: number,
): Promise<{ results: ObjectiveSearchResult[] }> {
  const params = new URLSearchParams({ q })
  if (workspace) params.set('workspace', workspace)
  if (limit) params.set('limit', String(limit))
  return api.get<{ results: ObjectiveSearchResult[] }>(`/objectives/search?${params.toString()}`)
}

// Natural-language AI search. Throws ApiError(502) when AI search is unavailable
// (e.g. ANTHROPIC_API_KEY unset) — callers surface a graceful message.
export function searchObjectivesAi(
  q: string,
  workspace?: string,
): Promise<{ results: ObjectiveAiSearchResult[] }> {
  return api.post<{ results: ObjectiveAiSearchResult[] }>('/objectives/search/ai', { q, workspace })
}

export { ApiError }
