/**
 * obj 904928 — what a PERSON is shown for a bot's own follow-up.
 *
 * A follow-up's note is an instruction the bot wrote for itself ("card_read
 * #904921, then restart the card once ..."). It is kept in full where the bot
 * and the audit trail read it (the stored chat row, `bot_followups.note`, the
 * activity log, the bot's Activity tab). The conversation shows one short plain
 * status line instead. These are the only texts the chat uses for it.
 */

/** The line for a follow-up that fired: what the bot is doing, never the note. */
export function followupFiredStatus(cardId: number | null | undefined): string {
  return typeof cardId === 'number' && cardId > 0 ? `Checking on card #${cardId}` : 'Running a scheduled check'
}

/** The line for a follow-up that was set: when it fires, never the note. `clock` is HH:MM, or null when unknown. */
export function followupScheduledStatus(clock: string | null | undefined): string {
  return clock ? `Follow-up scheduled for ${clock}` : 'Follow-up scheduled'
}
