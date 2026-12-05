/**
 * Dictation and spoken replies in the bot chat (obj 901870).
 *
 * A chat message whose words came (in whole or part) from the browser's speech
 * recognition is sent with `input: 'voice'`. Voice is an INPUT METHOD, never an
 * approval: the server refuses a dictated message that names a hard stop (move
 * money / payment details, revoke / replace / mint a credential or widen a
 * scope, Cloudflare DNS or Access, a deploy), and a turn that delivers a
 * dictated message cannot run the tools that perform those actions. The person
 * types the request instead; the existing approval paths are unchanged.
 */

/** The value a client sends as `input` on a dictated message. */
export const VOICE_INPUT = 'voice' as const

/** Error code of the 409 a dictated hard-stop message gets. */
export const VOICE_HARD_STOP_CODE = 'voice_hard_stop' as const

/** What the person reads when a dictated message is refused. */
export function voiceHardStopMessage(label: string): string {
  return `Not sent: voice can't ${label}. Clear the box and type it to send it.`
}
