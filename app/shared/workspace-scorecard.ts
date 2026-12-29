/**
 * Workspace scorecard (obj 904923): three read-only numbers per workspace for
 * the last 7 days, each compared with the 7 days before. Shapes shared by the
 * server service (`services/workspace-scorecard.ts`) and the workspace detail
 * card in Settings > Workspaces.
 */

export const SCORECARD_WINDOW_DAYS = 7

/** `up` = this week's number is higher, `down` = lower, `same` = equal, `null` = nothing to compare with. */
export type ScorecardDirection = 'up' | 'down' | 'same' | null

export interface ScorecardMetric {
  /** This week's value; `null` = no data for this metric in the last 7 days. */
  current: number | null
  /** The value for the 7 days before; `null` = no data then. */
  previous: number | null
  /** How many rows this week's value was computed from (deploys or cards). */
  current_count: number
  previous_count: number
  direction: ScorecardDirection
}

export interface WorkspaceScorecard {
  workspace: string
  window_days: number
  /** ISO times: previous window = [previous_start, current_start), current = [current_start, now). */
  now: string
  current_start: string
  previous_start: string
  /** Share (0..1) of ended deploys that ended rolled_back or rollback_failed. */
  rollback_rate: ScorecardMetric
  /** Median milliseconds from a card's created_at to reaching done. */
  request_to_done_ms: ScorecardMetric
  /** Share (0..1) of finished cards (done or cancelled) a person stepped in on. */
  step_in_rate: ScorecardMetric
}

/**
 * The one comparison rule. No data this week = no arrow (the UI says "No data
 * yet"); data this week but none the week before = the number with no arrow.
 */
export function scorecardDirection(current: number | null, previous: number | null): ScorecardDirection {
  if (current === null || previous === null) return null
  if (current > previous) return 'up'
  if (current < previous) return 'down'
  return 'same'
}

/** "12%" from 0.123; one decimal below 10% so a small rate is not shown as 0%. */
export function formatScorecardRate(value: number): string {
  const pct = value * 100
  if (pct > 0 && pct < 10) return `${Math.round(pct * 10) / 10}%`
  return `${Math.round(pct)}%`
}

/** "45 min", "3.5 h", "2.1 d" from milliseconds. */
export function formatScorecardDuration(ms: number): string {
  const minutes = ms / 60_000
  if (minutes < 1) return '< 1 min'
  if (minutes < 60) return `${Math.round(minutes)} min`
  const hours = minutes / 60
  if (hours < 24) return `${Math.round(hours * 10) / 10} h`
  return `${Math.round((hours / 24) * 10) / 10} d`
}
