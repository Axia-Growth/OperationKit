/**
 * Tell a worker its card's time limit in numbers (obj 904927).
 *
 * Cards are often filed with a stop condition like "the time limit is near:
 * commit, push and report". Until now the worker prompt never said what the
 * limit was, how much of it was used or what time the run started, so a worker
 * could only guess. On 2026-12-22 card #904922 reported "the 30-minute limit"
 * about 6 minutes into its first run; the server's own stop (which fires at the
 * limit, measured) had not fired.
 *
 * This block states the server's numbers: the limit, the minutes already used by
 * earlier runs, the minutes left as this run starts, and the clock time to
 * measure from. Empty string for a card with no time limit, so every other
 * prompt stays byte-identical.
 */
import type { Database } from 'better-sqlite3'
import { getAttempts, getSpend, resolveConfiguredCeiling } from './job-accounting.js'

export const TIME_LIMIT_PROMPT_HEADING = '## Time limit of this card (the server\'s numbers)'

/** "Near" in numbers, so a worker does not have to guess: the last tenth of the limit, at least 3 minutes. */
export function timeLimitNearMinutes(limitMinutes: number): number {
  return Math.max(3, Math.ceil(limitMinutes / 10))
}

export function buildTimeLimitBlock(
  db: Database,
  objective: { id: number; workspace?: string | null },
  now: Date = new Date(),
): string {
  const ceiling = resolveConfiguredCeiling(db, objective.id, objective.workspace)
  if (ceiling.wallclockMs === null) return ''
  // Same sum the runner's stop uses: the card's own limit, once more per granted continuation.
  const continues = getAttempts(db, objective.id, 'time_limit_continue')
  const allowedMs = ceiling.wallclockMs * (1 + continues)
  const usedMs = getSpend(db, objective.id).elapsedMs
  const limitMin = Math.round(allowedMs / 60_000)
  const usedMin = Math.floor(usedMs / 60_000)
  const leftMin = Math.max(0, Math.floor((allowedMs - usedMs) / 60_000))
  const near = timeLimitNearMinutes(limitMin)
  const hhmm = now.toISOString().slice(11, 16)
  return [
    TIME_LIMIT_PROMPT_HEADING,
    '',
    `This card may run for ${limitMin} minutes in total, counted across every run. Earlier runs used ${usedMin} minute${usedMin === 1 ? '' : 's'}, ` +
      `so about ${leftMin} minute${leftMin === 1 ? '' : 's'} are left as this run starts (${hhmm} UTC).`,
    'The server measures this and stops the run at the limit by itself; you cannot extend it.',
    `Do not guess how much time has passed from how much work you have done: run \`date -u\` and compare it with ${hhmm} UTC. ` +
      `"The time limit is near" means ${near} minutes or less are left by that clock, not earlier. Commit and push as you go so nothing is lost if the run is stopped.`,
  ].join('\n')
}
