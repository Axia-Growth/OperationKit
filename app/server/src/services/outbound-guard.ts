/**
 * Outbound guard for server-side HTTP requests whose destination a caller
 * picked (obj 902541: CodeQL js/request-forgery on the secrets broker and the
 * PostHog connection check).
 *
 * Three layers, all required:
 *   1. ALLOWLIST. https only, and the host must be an entry the SERVER holds
 *      (a secret's broker policy / a bot grant / the PostHog host list).
 *      `allowlistedHost` returns the host to dial built from that entry, and
 *      callers rebuild the request URL as `https://<that host>/<path>`, so the
 *      text the caller typed never decides where the socket goes.
 *   2. RESOLVED ADDRESS, before the request (`outboundHostRefusal`): internal
 *      names (localhost, *.internal, metadata.google.internal, …) are refused,
 *      and EVERY A/AAAA answer must be public: loopback, RFC 1918, link-local
 *      (169.254.169.254 metadata), CGNAT, unique-local, IPv4-mapped forms … all
 *      refuse the whole answer set.
 *   3. TRANSPORT (`guardedFetch`): safe-fetch with loopback OFF whatever
 *      NODE_ENV says. It re-checks the address it actually dials (DNS
 *      rebinding between 2 and the connect) and re-validates every redirect
 *      hop; callers that pass `redirect: 'manual'` get the 3xx back unfollowed.
 */
import dns from 'node:dns'
import net from 'node:net'
import { BlockedUrlError, createSafeFetch, type SafeFetch } from '../mcp-servers/safe-fetch.js'
import { checkResolvedAddress, validateMcpUrl } from '../mcp-servers/url-guard.js'

export { BlockedUrlError }

/** The env the guard judges with: loopback is never a legitimate destination here, not even under NODE_ENV=test. */
const NO_LOOPBACK_ENV: NodeJS.ProcessEnv = { CC_MCP_ALLOW_LOCALHOST: '0' }

/** Plain DNS labels (letters, digits, '-', '_'), dot-separated. Linear: every repetition starts with a dot. */
const DNS_LABELS = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/

/**
 * The host to dial for `host`, taken from the allowlist entry that admits it,
 * or null when no entry does. An exact entry is returned as written; a
 * `*.suffix` entry admits one or more plain DNS labels in front of the suffix
 * (never the apex, never a look-alike such as `evilsupabase.co`).
 */
export function allowlistedHost(host: string, entries: readonly string[]): string | null {
  const h = host.toLowerCase().replace(/\.$/, '')
  const exact = entries.find(e => e === h)
  if (exact !== undefined) return exact
  for (const e of entries) {
    if (!e.startsWith('*.')) continue
    const suffix = e.slice(1) // ".supabase.co"
    if (h.length <= suffix.length || !h.endsWith(suffix)) continue
    const sub = h.slice(0, h.length - suffix.length)
    if (DNS_LABELS.test(sub)) return sub + suffix
  }
  return null
}

// ── Resolved-address check ───────────────────────────────────────────────────

export type LookupAll = (hostname: string) => Promise<Array<{ address: string; family: number }>>
const systemLookup: LookupAll = h => dns.promises.lookup(h, { all: true, verbatim: true })
let lookupImpl: LookupAll = systemLookup
/** Test seam: answer DNS from a fake. */
export function setOutboundDnsLookupForTests(f: LookupAll | null): void {
  lookupImpl = f ?? systemLookup
}

export const OUTBOUND_DNS_TIMEOUT_MS = 5_000

/**
 * Why the server must not send a request to `hostname`, or null when it may.
 * Never throws. One message for "did not resolve" and "resolved to an internal
 * address", so a caller cannot use the refusal to map internal names.
 */
export async function outboundHostRefusal(hostname: string): Promise<string | null> {
  const bare = hostname.replace(/^\[|\]$/g, '')
  const shown = net.isIP(bare) === 6 ? `[${bare}]` : bare
  const syntax = validateMcpUrl(`https://${shown}/`, NO_LOOPBACK_ENV)
  if (!syntax.ok) return `destination '${hostname}' is not on the public internet`
  if (net.isIP(bare)) {
    return checkResolvedAddress(bare, NO_LOOPBACK_ENV) ? `destination '${hostname}' is not a public address` : null
  }
  const refused = `destination '${hostname}' did not resolve to a public address`
  let timer: NodeJS.Timeout | undefined
  try {
    const answers = await Promise.race([
      lookupImpl(bare),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS timeout')), OUTBOUND_DNS_TIMEOUT_MS) }),
    ])
    if (!Array.isArray(answers) || answers.length === 0) return refused
    // Any internal answer refuses the whole set: a zone that mixes one public
    // record with 127.0.0.1 must not win a race.
    if (answers.some(a => !a || typeof a.address !== 'string' || checkResolvedAddress(a.address, NO_LOOPBACK_ENV))) return refused
    return null
  } catch {
    return refused
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── Transport ────────────────────────────────────────────────────────────────

/**
 * A fetch that runs the resolved-address check first, then sends through
 * safe-fetch with loopback off (connect-time address check, every redirect hop
 * re-validated). A refusal rejects with BlockedUrlError.
 */
export function guardedFetch(opts: { timeoutMs?: number; maxBodyBytes?: number; maxRedirects?: number } = {}): SafeFetch {
  const transport = createSafeFetch({ ...opts, env: NO_LOOPBACK_ENV })
  return async (input, init) => {
    const why = await outboundHostRefusal(new URL(input).hostname)
    if (why) throw new BlockedUrlError(why)
    return transport(input, init)
  }
}

/** `s` without trailing '/' characters (a loop, not `/\/+$/`, which backtracks quadratically on long runs). */
export function trimTrailingSlashes(s: string): string {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--
  return s.slice(0, end)
}
