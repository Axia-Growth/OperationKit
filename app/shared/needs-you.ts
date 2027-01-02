/**
 * obj 904931 — the ONE "Needs you" count.
 *
 * Every surface (sidebar, Board, Goals, Notifications, the Needs you page and
 * the per-bot chips) reads this one shape from this one server function
 * (server/src/services/needs-you-count.ts, GET /api/needs-you/count). It is
 * for the signed-in person and the current workspace scope, split in three:
 *
 *   decisions  what only the person can answer or unblock: open decisions they
 *              may answer, plus the other true human blockers the badge has
 *              counted since L-27 C4 (Needs access, a blocked card ask, a goal
 *              no bot could unstick)
 *   cards      cards to sign off: a review card with nobody working on it
 *              (the Board's Needs you + Ready for review lanes) that is not
 *              already counted under decisions
 *   goals      goals (loops) to close: in review, and this person may close them
 *
 * `total` is always the sum of the three parts, and each part's count is the
 * number of rows its list returns, by construction.
 */
export const NEEDS_YOU_PARTS = ['decisions', 'cards', 'goals'] as const
export type NeedsYouPart = (typeof NEEDS_YOU_PARTS)[number]

/** Plain words, the same on every surface. */
export const NEEDS_YOU_PART_LABELS: Record<NeedsYouPart, string> = {
  decisions: 'Decisions',
  cards: 'Cards to sign off',
  goals: 'Goals to close',
}

export function isNeedsYouPart(v: unknown): v is NeedsYouPart {
  return typeof v === 'string' && (NEEDS_YOU_PARTS as readonly string[]).includes(v)
}

export type NeedsYouParts = Record<NeedsYouPart, number>

export type NeedsYouRowKind =
  /** An open decision the person may answer. */
  | 'decision'
  /** A card waiting for access only the person can give. */
  | 'access'
  /** A card with a blocking ask (blocker, missing secret, stalled, over its ceiling, approval beyond its grant). */
  | 'blocked_card'
  /** A goal no bot could unstick. */
  | 'blocked_goal'
  /** A card to sign off. */
  | 'card'
  /** A goal to close. */
  | 'goal'

/** One row of a part's list. `key` is unique within the whole count. */
export interface NeedsYouRow {
  key: string
  part: NeedsYouPart
  kind: NeedsYouRowKind
  /** The decision, card or goal id (by `kind`). */
  id: number
  title: string
  workspace: string
  /** Raw bot key (slug, name or alias) the row is about, if any. */
  bot: string | null
  /** The card behind a decision or access row. */
  objective_id?: number | null
  /** The goal behind a loop-only decision. */
  loop_id?: number | null
  /** One short line of why it waits ("Needs access", "Missing secret", "Ready for review"). */
  note: string
}

/** Each part's count per chat bot slug; `other` = about no listed bot. */
export interface NeedsYouBotSplit {
  by_bot: Record<string, NeedsYouParts>
  other: NeedsYouParts
}

export interface NeedsYouCountResponse {
  /** null = every workspace the person can see. */
  workspace: string | null
  total: number
  /** The sidebar badge number: `needsYouBadgeCount(parts)`, never the total (obj 905479). */
  badge: number
  parts: NeedsYouParts
  split: NeedsYouBotSplit
  /** Present when `?part=` asked for a list: exactly `parts[part]` rows. */
  rows?: NeedsYouRow[]
  // The fields below describe the `decisions` part in the shape the badge
  // has read since obj 902546, so a tab can drop a decision it just answered.
  /** = parts.decisions (kept for older clients of /decisions/queue/count). */
  count: number
  /** Open decision ids in the `decisions` part. */
  ids: number[]
  by_bot: Record<string, number>
  other: number
  bot_of: Record<string, string | null>
  decisions_count: number
  decisions_by_bot: Record<string, number>
  blockers_count: number
  blockers_by_bot: Record<string, number>
  blockers_other: number
  breakdown: { decisions: number; access_needs: number; card_blockers: number; loop_blockers: number }
}

export function emptyNeedsYouParts(): NeedsYouParts {
  return { decisions: 0, cards: 0, goals: 0 }
}

export function needsYouTotal(parts: NeedsYouParts): number {
  return parts.decisions + parts.cards + parts.goals
}

/**
 * obj 905479: the number on the orange sidebar "Needs you" badge. Only the
 * real asks: open decisions waiting on the person plus blocked / access
 * requests (the `decisions` part). Cards to sign off and goals to close are
 * left out: they stay on the Needs you page, and Goals has its own badge.
 */
export function needsYouBadgeCount(parts: NeedsYouParts): number {
  return parts.decisions
}

/** "12 need you: 3 decisions, 7 cards to sign off, 2 goals to close" (for a title or screen reader). */
export function needsYouSentence(parts: NeedsYouParts): string {
  const total = needsYouTotal(parts)
  if (total === 0) return 'Nothing needs you'
  return `${total} need${total === 1 ? 's' : ''} you: ${parts.decisions} decision${parts.decisions === 1 ? '' : 's'}, `
    + `${parts.cards} card${parts.cards === 1 ? '' : 's'} to sign off, ${parts.goals} goal${parts.goals === 1 ? '' : 's'} to close`
}
