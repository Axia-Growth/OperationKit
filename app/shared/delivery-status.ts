/**
 * Shipping pipeline (L-27 B6, obj 902857): is a merged change actually live?
 *
 *   PR merged  →  Public repo synced  →  Live on server
 *
 * One pipeline per card that has a pull request on this install's own code
 * repo, read with the card (`GET /api/objectives/:id/verification` →
 * `delivery`) and per loop (`GET /api/loops/:id/delivery`). Read-only: nothing
 * here merges, syncs, deploys or restarts anything.
 *
 * What a reader gets is ONLY the step states, a time and a reason CODE from the
 * closed list below. No commit id, host path, backup folder or secret name is
 * ever part of it, so a member sees exactly what an admin sees.
 */

export type DeliveryStepKey = 'merged' | 'synced' | 'live'

/**
 *  - done         the step is finished
 *  - in_progress  it is under way right now (sync pull request open, deploy running)
 *  - not_yet      a source was read and the step has not happened
 *  - unknown      the source could not be read: shown as "Not known", never guessed
 */
export type DeliveryStepState = 'done' | 'in_progress' | 'not_yet' | 'unknown'

/** Why a step is in its state. A closed list: the server never sends free text. */
export const DELIVERY_REASONS = [
  // merged
  'pr_open',
  'pr_state_unreadable',
  // synced
  'waiting_for_merge',
  'sync_check_running',
  'sync_check_failed',
  'in_sync_pr',
  'in_sync_pr_blocked',
  'not_in_public_repo',
  'public_repo_unreadable',
  // live
  'deploy_running',
  'waiting_for_deploy',
  'live_commit_unreadable',
  // shared
  'merge_commit_unknown',
  'history_unreadable',
] as const

export type DeliveryReason = (typeof DELIVERY_REASONS)[number]

export interface DeliveryStep {
  key: DeliveryStepKey
  state: DeliveryStepState
  /** When the step finished (ISO), when known. Only ever set on a `done` step. */
  at: string | null
  reason: DeliveryReason | null
}

export interface DeliveryPipeline {
  /** The pull request the pipeline follows. */
  pr_number: number
  pr_url: string | null
  /** `merged`, then `synced` (left out on an install with no public copy), then `live`. */
  steps: DeliveryStep[]
  checked_at: string
}

/** One linked card's pipeline on the loop page. */
export interface LoopDeliveryCard {
  id: number
  title: string
  delivery: DeliveryPipeline
}

export interface LoopDelivery {
  loop_id: number
  /** Linked cards the viewer can open whose pull request is merged, newest first. */
  cards: LoopDeliveryCard[]
  /** Merged cards left out because one read covers at most {@link LOOP_DELIVERY_MAX_CARDS}. */
  more: number
}

/** A loop read follows at most this many merged cards. */
export const LOOP_DELIVERY_MAX_CARDS = 12

export const DELIVERY_STEP_LABEL: Record<DeliveryStepKey, string> = {
  merged: 'PR merged',
  synced: 'Public repo synced',
  live: 'Live on server',
}

export const DELIVERY_STATE_WORDS: Record<DeliveryStepState, string> = {
  done: 'Done',
  in_progress: 'In progress',
  not_yet: 'Not yet',
  unknown: 'Not known',
}

const REASON_WORDS: Record<DeliveryReason, string> = {
  pr_open: 'The pull request is open and not merged.',
  pr_state_unreadable: 'GitHub could not be read just now, so the merge is not known.',
  waiting_for_merge: 'This starts once the pull request is merged.',
  sync_check_running: 'The safety check that prepares the public copy is running.',
  sync_check_failed: 'The safety check before the public sync failed, so this change is not in the public repo.',
  in_sync_pr: 'The change is in the public sync pull request, which is not merged yet.',
  in_sync_pr_blocked: 'The change is in the public sync pull request, which is blocked by a check or a review.',
  not_in_public_repo: 'The change is not in the public repo yet.',
  public_repo_unreadable: 'The public repo could not be read just now.',
  deploy_running: 'A deploy is running now.',
  waiting_for_deploy: 'Merged, and waiting for a deploy.',
  live_commit_unreadable: 'The server could not tell which version it is running.',
  merge_commit_unknown: 'The merge could not be matched to a commit, so this step is not known.',
  history_unreadable: 'The code history could not be read just now.',
}

export function deliveryReasonText(reason: DeliveryReason | null): string | null {
  return reason ? REASON_WORDS[reason] ?? null : null
}

export type DeliveryTone = 'ok' | 'warn' | 'neutral'

export function deliveryTone(state: DeliveryStepState): DeliveryTone {
  return state === 'done' ? 'ok' : state === 'in_progress' ? 'warn' : 'neutral'
}

/** "PR merged: Done" in one line, for a chip title or a screen reader. */
export function deliveryStepText(step: DeliveryStep): string {
  return `${DELIVERY_STEP_LABEL[step.key]}: ${DELIVERY_STATE_WORDS[step.state]}`
}

/** The whole pipeline in one sentence: "Live on server", "Merged, not live yet" … */
export function deliverySummary(p: DeliveryPipeline): string {
  const by = new Map(p.steps.map(s => [s.key, s]))
  const merged = by.get('merged')
  const synced = by.get('synced')
  const live = by.get('live')
  if (live?.state === 'done') return 'Live on server'
  if (merged?.state === 'unknown') return 'Merge not known'
  if (merged?.state !== 'done') return 'Not merged yet'
  if (live?.state === 'in_progress') return 'Merged, deploy running'
  if (live?.state === 'unknown') return 'Merged, live state not known'
  if (synced && synced.state === 'done') return 'Merged and synced, not live yet'
  return 'Merged, not live yet'
}

export function isDeliveryPipeline(v: unknown): v is DeliveryPipeline {
  const p = v as DeliveryPipeline | null
  return !!p && typeof p === 'object' && Array.isArray(p.steps) && p.steps.length > 0 && p.steps.every(s => !!s && typeof s.key === 'string' && typeof s.state === 'string')
}
