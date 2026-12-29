/**
 * The credentialed CORS policy as an explicit allowlist check (obj 905254).
 *
 * `cors({ origin: string[], credentials: true })` did the same comparison, but
 * took whatever the configured list held — including a stray `null` or `*`
 * entry in CORS_ORIGINS, which with credentials on would hand a sandboxed
 * iframe (`Origin: null`) the caller's cookies. Here the list is narrowed to
 * real http(s) origins once, and a request origin is echoed back only when it
 * is exactly one of them.
 *
 * Headers are what the array form produced: an allowed origin gets
 * `Access-Control-Allow-Origin: <that origin>` + `Vary: Origin`; anything else
 * gets `Vary: Origin` and no allow-origin (the empty list below keeps the
 * `cors` package on that same code path, preflight included).
 */
import type { CorsOptions } from 'cors'

type OriginCallback = (err: Error | null, origin?: string | string[]) => void

/** Only `http(s)://…` entries can ever be a browser's Origin; everything else is dropped. */
export function httpOriginsOnly(origins: readonly string[]): string[] {
  return origins.filter(o => typeof o === 'string' && (o.startsWith('https://') || o.startsWith('http://')))
}

export function corsOriginAllowlist(origins: readonly string[]): NonNullable<CorsOptions['origin']> {
  const allowed = new Set(httpOriginsOnly(origins))
  return (requestOrigin: string | undefined, callback: OriginCallback): void => {
    if (requestOrigin !== undefined && allowed.has(requestOrigin)) callback(null, requestOrigin)
    else callback(null, [])
  }
}
