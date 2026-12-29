/**
 * May this bot job start by itself, and may it keep running? (obj 900323, G1/G12.)
 *
 * Two separate questions, deliberately not merged:
 *
 *  - **Start** (`decideBotJobStart`) — an AUTOMATIC start needs an explicitly
 *    configured, finite ceiling. This reuses `guardAutoStartCeiling` from obj
 *    900322 on the existing `bounded` path rather than inventing a second
 *    policy, so the one honest distinction that round established is preserved
 *    verbatim: the **wall-clock** ceiling is ENFORCED by the runner, and the
 *    **cost** ceiling is ADVISORY — no measured provider spend is collected, so
 *    it is not a billing cap and this module never claims it is.
 *    No ceiling configured → the job is FILED and left for a person to start.
 *    It is never started on a guessed budget: this module contains no numbers.
 *
 *  - **Worker singularity** (`claimBotJobSession`) — one live worker per card,
 *    via the existing `obj:<id>` identity lease. A follow-up on a running job
 *    ATTACHES to the live session; it never spawns a second worker and never
 *    opens a second card. Crash/cancel then resume takes the lease back because
 *    the dead holder fails `isAlive`.
 */
import type { Database } from 'better-sqlite3'
import { guardAutoStartCeiling, type AutoStartGuardVerdict } from '../job-accounting.js'
import { isQueueAutostartEnabledFor } from '../../lib/queue-autostart.js'
import { claimObjectiveSession, type ClaimOutcome } from '../objective-session-claim.js'
import { appPanelClickPath } from '../agent-chat/app-routes-tool.js'

/** The panel's name in the app. Its click path comes from the app map, never from a string here. */
export const QUEUE_AUTOSTART_PANEL_NAME = 'Queue auto-start'

/**
 * Where an admin switches queue auto-start on, as the app's own route list gives
 * it (obj 904870: the old hard-coded "Workflows > Runs > …" went stale when the
 * panel moved). If the map ever stops listing the panel, name the panel only
 * rather than guess a path.
 */
export function queueAutostartPanelPath(): string {
  return appPanelClickPath(QUEUE_AUTOSTART_PANEL_NAME) ?? QUEUE_AUTOSTART_PANEL_NAME
}

export interface StartDecision {
  allowed: boolean
  mode: 'auto' | 'manual'
  /** `ok` | `auto_start_no_ceiling` | `auto_start_ceiling_exceeded` | `replay` */
  code: string
  reason: string
  ceiling?: AutoStartGuardVerdict['ceiling']
  /** Honest split from obj 900322 / PR 657. Never conflated. */
  enforcement?: { wallclock: 'enforced' | 'unset'; cost: 'advisory' | 'unset' }
}

export function decideBotJobStart(
  db: Database,
  job: { objectiveId: number; workspace: string | null },
): StartDecision {
  const verdict = guardAutoStartCeiling(db, { id: job.objectiveId, workspace: job.workspace }, { path: 'bounded' })
  const enforcement = {
    wallclock: verdict.ceiling.wallclockMs === null ? ('unset' as const) : ('enforced' as const),
    cost: verdict.ceiling.costUsd === null ? ('unset' as const) : ('advisory' as const),
  }
  if (!verdict.allowed) {
    return {
      allowed: false,
      mode: 'manual',
      code: verdict.code ?? 'auto_start_refused',
      reason: verdict.reason ?? 'Auto-start refused.',
      ceiling: verdict.ceiling,
      enforcement,
    }
  }
  // obj 902955: a finite ceiling only tells the RUNNER when to stop — it says
  // nothing about whether anything ever STARTS the card. The thing that
  // actually starts a `create_objective` card is the separate per-workspace
  // `queue_autostart` sweep (services/queue-autostart.ts). Without this check,
  // a workspace with a perfectly good ceiling but queue auto-start simply never
  // turned on was told "cleared to start" and then sat in queue indefinitely,
  // with nothing ever telling the bot (or the person reading its report) why
  // (card #902936, L-13).
  if (!isQueueAutostartEnabledFor(db, job.workspace)) {
    return {
      allowed: false,
      mode: 'manual',
      code: 'queue_autostart_disabled',
      // obj 904870: the sweep only starts never-run cards queued AT OR AFTER the
      // workspace's switch-on time (lib/queue-autostart.ts), and filing sets no
      // start request. So this card stays queued even after the switch is turned
      // on. The message must say so: the old wording promised the opposite.
      reason:
        `A finite ceiling is configured (source ${verdict.ceiling.source}), but queue auto-start is OFF for ` +
        `workspace '${job.workspace ?? '(none)'}' (${queueAutostartPanelPath()}, admins only). ` +
        'This card will NOT start by itself, and it stays queued even after an admin turns queue auto-start on there: ' +
        'only cards filed after the switch-on are started. To run this work, a person presses Start on this card, ' +
        'or a new card is filed after the switch-on.',
      ceiling: verdict.ceiling,
      enforcement,
    }
  }
  return {
    allowed: true,
    mode: 'auto',
    code: 'ok',
    reason:
      `Bounded auto-start allowed (ceiling source ${verdict.ceiling.source}). ` +
      `Wall-clock ceiling ${enforcement.wallclock}; cost ceiling ${enforcement.cost} ` +
      '(advisory means reported, not a billing hard stop — no measured provider spend is collected).',
    ceiling: verdict.ceiling,
    enforcement,
  }
}

/**
 * Take (or attach to) the card's single-worker lease. A thin pass-through so
 * every bot-job start path goes through the SAME lease as every other spawn
 * path — a second mechanism here would be a second way to get two workers.
 */
export function claimBotJobSession(
  db: Database,
  objectiveId: number,
  sessionId: string,
  isAlive: (sessionId: string) => boolean,
): ClaimOutcome {
  return claimObjectiveSession(db, objectiveId, sessionId, isAlive)
}
