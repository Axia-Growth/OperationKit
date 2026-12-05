/**
 * Voice is not a bypass (obj 901870).
 *
 * The bot chat composer can dictate (browser speech recognition). A dictated
 * message reaches the server with `input: 'voice'` and is stored with
 * `meta.input = 'voice'`. Two walls keep it from approving a hard stop:
 *
 *  1. `voiceHardStop(text)` — the route refuses (409 `voice_hard_stop`) a
 *     dictated message that names one. Same cautious classifier the Running
 *     work command path uses (`commandHardStop`), so the two cannot drift.
 *  2. `voiceToolRefusal(fn)` — a turn that delivers any dictated message
 *     cannot run the tools that DO those things (Cloudflare DNS / Access, a
 *     deploy). This covers the short spoken "yes, do it" after the bot asked,
 *     which no word classifier can catch.
 *
 * Typing the same words is the way through; every existing approval path
 * (decisions, grants, Deploy on your word, a person on GitHub) is unchanged.
 * Pure: no database.
 */
import { voiceHardStopMessage } from '@operationkit/shared'
import { commandHardStop, type HardStopHit } from './session-command-hard-stops.js'

/** The first hard stop a dictated message names, or null. */
export function voiceHardStop(text: string): HardStopHit | null {
  return commandHardStop(text)
}

/** The refusal line for a dictated hard-stop message. */
export function voiceHardStopRefusal(hit: HardStopHit): string {
  return voiceHardStopMessage(hit.label)
}

/**
 * Chat tools a voice turn may never run, with what they would do. Money has no
 * chat tool (Full access `billing` is walled separately); credential minting /
 * revoking has none either. Merges keep their own walls (grant, AI review, CI).
 */
export const VOICE_REFUSED_TOOLS: Readonly<Record<string, string>> = {
  cloudflare_access: 'change Cloudflare Access',
  cloudflare_dns: 'change Cloudflare DNS',
  cloudflare_run: 'change Cloudflare settings',
  dev_deploy: 'deploy',
  deploy_on_owner_word: 'deploy',
}

/** null = allowed; else the line the model (and the person) reads. */
export function voiceToolRefusal(fnName: string): string | null {
  const what = VOICE_REFUSED_TOOLS[fnName]
  if (!what) return null
  return `Refused: this turn came from dictation, and voice can't ${what}. Ask the person to type the request in the chat box; a typed message is the approval.`
}
