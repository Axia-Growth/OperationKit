/**
 * Where a "reply moved to another account" notice goes (obj 904930).
 *
 * The notice used to be a row in the chat conversation ("Seat 4 reached its
 * usage limit, so this reply moved to Seat 8"). It is not something the person
 * chatting has to act on, so it is no longer written to the conversation. It is
 * kept for admins in two places instead:
 *
 *   - the seat audit log (`seat_audit_log`, action `chat_reply_moved`), read by
 *     `GET /api/admin/seats/audit` next to every other seat event;
 *   - one `[agent-chat] seat moved …` line in the server log.
 *
 * Settings → Seats already shows the account that was left behind as "Cooling
 * down until … (usage limit)", so the state itself was never only in the chat.
 *
 * A reply that could NOT be made (no account left, the provider failed) never
 * comes through here: it is a ProviderUnavailableError / ProviderError and is
 * still shown in the conversation in plain words.
 *
 * Seat LABELS only: no email, no credential.
 */
import { getDb } from '../../db/index.js'
import { seatMoveLine, type SeatMove } from './providers.js'

export const SEAT_MOVE_AUDIT_ACTION = 'chat_reply_moved'

/** Record a moved reply for admins. Never throws: a failed write must not fail the reply. */
export function logSeatMove(move: SeatMove, who: { botSlug: string; userId?: number | null; provider?: string }): void {
  const line = seatMoveLine(move)
  console.log(`[agent-chat] seat moved: ${line} (bot=${who.botSlug}${who.userId != null ? ` user=${who.userId}` : ''}${who.provider ? ` provider=${who.provider}` : ''})`)
  try {
    getDb()
      .prepare('INSERT INTO seat_audit_log (actor_user_id, action, seat_id, detail) VALUES (?, ?, ?, ?)')
      .run(null, SEAT_MOVE_AUDIT_ACTION, move.to, `bot=${who.botSlug} ${line}`.slice(0, 500))
  } catch (err) {
    console.warn('[agent-chat] seat move audit write failed:', err instanceof Error ? err.message : err)
  }
}
