/**
 * Objectives-create bearer-token gate (obj 702304).
 *
 * `POST /api/internal/objectives` was localhost-only (network origin) so only
 * on-box callers (kitchen-loop, meeting-queue, planner sessions) could create
 * board cards. The Cattle AI thread self-improvement scanner runs on a DIFFERENT
 * host (the example2-ops droplet) and must POST proposed fix-objectives cross-host.
 *
 * Rather than widen the localhost trust boundary, we mint a SEPARATE, narrowly
 * scoped bearer token — `OBJECTIVES_API_TOKEN` — that authorizes ONLY
 * objective-create (never deploy/restart/test-credentials, which stay behind
 * `INTERNAL_API_SECRET`). A request is accepted when it carries a valid
 * `Authorization: Bearer <OBJECTIVES_API_TOKEN>` OR originates from localhost;
 * otherwise the create route returns 401. The token is optional: when
 * `OBJECTIVES_API_TOKEN` is unset the route degrades to the previous
 * localhost-only behaviour, so existing first-party callers are never broken.
 *
 * Mirrors the constant-time-compare shape of middleware/internal-secret.ts.
 */
import fs from 'fs'
import type { Request } from 'express'
import { safeEqual } from '../lib/crypto-util.js'

/** Default file-secret location (mounted data volume). */
const DEFAULT_TOKEN_FILE = '/app/data/objectives-api-token'

/**
 * The configured objective-create token, or null when unset/blank.
 *
 * Resolves from `OBJECTIVES_API_TOKEN` first; if unset, falls back to a
 * file-based secret (Docker-secret style) at `$OBJECTIVES_API_TOKEN_FILE` or
 * `/app/data/objectives-api-token`. The file fallback exists because a NEW env
 * var only reaches the process when the doppler-run PID1 restarts (a full
 * container restart), whereas a mounted secret file is read live on each call —
 * so the token can be provisioned/rotated without a container restart. Read per
 * request (not cached) so rotation takes effect immediately.
 */
export function getObjectivesApiToken(): string | null {
  const fromEnv = process.env.OBJECTIVES_API_TOKEN
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim()
  const file = process.env.OBJECTIVES_API_TOKEN_FILE || DEFAULT_TOKEN_FILE
  try {
    const v = fs.readFileSync(file, 'utf8').trim()
    return v.length > 0 ? v : null
  } catch {
    return null
  }
}

const LINE_TERMINATOR = /[\n\r\u2028\u2029]/
const WHITESPACE = /\s/

/**
 * Linear-time equivalent of `/^Bearer\s+(.+)$/i.exec(header)?.[1] ?? null`
 * (`/^Bearer\s+(.+)$/` with `caseSensitive: true`). The regex form backtracks
 * polynomially on a long run of whitespace with no token after it (CodeQL
 * js/polynomial-redos), so the header is scanned once instead. Returns exactly
 * what the regex's capture group held, untrimmed, or null for no match.
 */
export function parseBearerToken(header: string, opts: { caseSensitive?: boolean } = {}): string | null {
  const scheme = header.slice(0, 6)
  if (opts.caseSensitive ? scheme !== 'Bearer' : scheme.toLowerCase() !== 'bearer') return null
  const rest = header.slice(6)
  let ws = 0
  while (ws < rest.length && WHITESPACE.test(rest[ws])) ws++
  if (ws === 0) return null // `\s+` needs at least one whitespace character
  if (ws < rest.length) {
    // `\s+` takes every leading space; `.+` cannot cross a line terminator.
    const token = rest.slice(ws)
    return LINE_TERMINATOR.test(token) ? null : token
  }
  // Only whitespace after the scheme: `\s+` gives its last character back to `.+`.
  if (ws < 2 || LINE_TERMINATOR.test(rest[ws - 1])) return null
  return rest[ws - 1]
}

/**
 * True when the request carries a valid `Authorization: Bearer <token>` matching
 * `OBJECTIVES_API_TOKEN`. Header parsing is case-insensitive on both the header
 * name and the `Bearer` scheme; the comparison is constant-time. Returns false
 * when no token is configured, so an unset env var never authorizes a caller.
 */
export function hasValidObjectivesToken(req: Request): boolean {
  const expected = getObjectivesApiToken()
  if (!expected) return false
  const header = req.header('authorization') || ''
  const token = parseBearerToken(header.trim())
  if (token === null) return false
  const provided = token.trim()
  if (!provided) return false
  return safeEqual(provided, expected)
}

/**
 * True when this request is the ONE call the objectives token authorizes:
 * `POST /api/internal/objectives` (obj 902467, audit F3). The token used to be
 * accepted as a general internal credential, which made a create-only token a
 * board-wide READ principal on every `/api/internal/*` route. Express routes
 * case-insensitively and ignores a trailing slash, so this does too.
 */
export function isObjectivesCreateRequest(req: Request): boolean {
  if (req.method.toUpperCase() !== 'POST') return false
  const full = `${req.baseUrl || ''}${req.path || ''}`.toLowerCase().replace(/\/+$/, '')
  return full === '/api/internal/objectives'
}

/** A valid objectives token on the one route it is for — and nowhere else. */
export function hasObjectivesCreateToken(req: Request): boolean {
  return isObjectivesCreateRequest(req) && hasValidObjectivesToken(req)
}
