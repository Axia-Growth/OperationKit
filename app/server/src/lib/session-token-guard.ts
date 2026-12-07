/**
 * Shared checks for routes that accept a card's `X-CC-Session-Token`
 * (audit F4, obj 902468).
 *
 * A session token is minted for a worker or reviewer session that runs ON this
 * host (tmux) or in one of its card sandboxes (jail). Nothing legitimate ever
 * presents one from off the box, so a token that arrives through the public
 * proxy (forwarding headers) or from a non-trusted peer is a replay: refuse it
 * before it reaches a secret, a cookie mint or a write.
 *
 * - `sessionTokenRequestRefusal` — off-box (403 `session_token_off_box`) and,
 *   for a write, a REVIEWER's read-only token (403 `session_token_read_only`).
 * - `sessionUserRefusal` — the acting user behind the token was deleted
 *   (403 `user_revoked`). Users are hard-deleted, so a missing row is the
 *   revocation signal; a token minted with no acting user is unaffected.
 *
 * `isLocalhost` already counts the configured card-sandbox CIDRs
 * (`INTERNAL_TRUSTED_PEER_CIDRS`) as on-box, so jailed sessions keep working.
 */
import type { Request } from 'express'
import type Database from 'better-sqlite3'
import { isLocalhost } from './is-localhost.js'
import type { SessionTokenClaims } from './session-trust.js'

export interface SessionTokenRefusal {
  status: 403
  code: 'session_token_off_box' | 'session_token_read_only' | 'user_revoked'
  error: string
}

export function sessionTokenRequestRefusal(
  req: Request,
  claims: Pick<SessionTokenClaims, 'readOnly'>,
  opts: { write?: boolean } = {},
): SessionTokenRefusal | null {
  if (!isLocalhost(req)) {
    return {
      status: 403,
      code: 'session_token_off_box',
      error: 'A card session token is accepted only from this host or its card sandboxes',
    }
  }
  if (opts.write && claims.readOnly) {
    return {
      status: 403,
      code: 'session_token_read_only',
      error: 'This is a read-only (reviewer) session token; it cannot use secrets or change anything',
    }
  }
  return null
}

export function sessionUserRefusal(
  db: Database.Database,
  claims: Pick<SessionTokenClaims, 'actingUserId'>,
): SessionTokenRefusal | null {
  if (claims.actingUserId == null) return null
  const row = db.prepare('SELECT 1 FROM users WHERE id = ?').get(claims.actingUserId)
  if (row) return null
  return {
    status: 403,
    code: 'user_revoked',
    error: 'The person this card acts for no longer exists, so its session token is revoked',
  }
}
