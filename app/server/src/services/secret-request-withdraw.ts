/**
 * Withdraw a pending secret request by NAME (obj 902874).
 *
 * A request (`objectives.needs_secret`) that is no longer needed (the work
 * finished without it, or the value was saved under another name) is removed
 * by someone who knows it is stale: the card's own worker, the card owner or an
 * admin in the app ("Not needed" in Needs you > Blocked work), or a Full access
 * bot in the card's workspace. There is no name guessing here: only an exact
 * pending name is removed.
 *
 * This never reads, writes or re-scopes a secret, and never touches who may use
 * one: it edits the card's request list only. Names only, in the result and in
 * the one activity line. Withdrawing never restarts a card.
 */
import type { NeedsSecretItem, Objective } from '@operationkit/shared'
import { parseNeedsSecret } from './objectives-helpers.js'
import { saveNeedsSecret } from './secret-requests.js'
import { logActivity } from './activity-log.js'

export interface WithdrawResult {
  /** Names that were pending and are now removed. */
  withdrawn: string[]
  /** Names asked for that were not pending on the card (nothing changed for them). */
  not_pending: string[]
  /** What is still pending on the card. */
  needs_secret: NeedsSecretItem[]
}

/** The names still pending on a card. Names only. */
export function pendingSecretNames(objective: Objective): string[] {
  return parseNeedsSecret((objective as unknown as { needs_secret?: unknown }).needs_secret).map(i => i.name)
}

/**
 * Remove `names` from the card's pending requests. `actor` is a short label for
 * the activity line ("worker", "admin", "bot:dev for admin"); never a value.
 */
export function withdrawSecretRequests(objective: Objective, names: string[], actor: string): WithdrawResult {
  const items = parseNeedsSecret((objective as unknown as { needs_secret?: unknown }).needs_secret)
  const wanted = new Set(names)
  const withdrawn = items.filter(i => wanted.has(i.name)).map(i => i.name)
  const not_pending = [...wanted].filter(n => !withdrawn.includes(n))
  if (withdrawn.length === 0) return { withdrawn, not_pending, needs_secret: items }
  const keep = items.filter(i => !wanted.has(i.name))
  const updated = saveNeedsSecret(objective.id, keep)
  logActivity({
    project: objective.project || 'operationkit',
    workspace: objective.workspace ?? undefined,
    objective_id: objective.id,
    event_type: 'milestone',
    title: `Secret request ${withdrawn.join(', ')} withdrawn as not needed (${actor})`,
    metadata: { kind: 'secret_request_withdrawn', secret_names: withdrawn, by: actor },
  })
  return { withdrawn, not_pending, needs_secret: updated.needs_secret ?? [] }
}
