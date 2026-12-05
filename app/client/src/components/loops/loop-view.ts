import { LOOP_CARD_GROUPS, type LoopCardCounts, type LoopCardGroup, type LoopDisplayStatus, type LoopStatusFilter } from '@operationkit/shared'
import type { LoopFeedItem, LoopsSummary } from './loops-api'

/* Pure view rules for the loops feed (obj 902222, design §9.1 / §9.2). No React,
   so the tests read them directly and the org feed and the bot tab share them. */

/** One chip of the status strip. `null` = no chip picked: every open + review loop. */
export type LoopStripKey = 'needs_person' | 'review' | 'stuck' | 'working' | 'closed'

export const LOOP_STRIP: ReadonlyArray<{ key: LoopStripKey; label: string; counted: boolean }> = [
  // "Needs you" counts review too (design §4: review is also an ask of the person,
  // shown again on its own as "Waiting for review").
  { key: 'needs_person', label: 'Needs you', counted: true },
  { key: 'review', label: 'Waiting for review', counted: true },
  { key: 'stuck', label: 'Stuck', counted: true },
  { key: 'working', label: 'Working', counted: true },
  // Closed has no number in the design: it is history, not a to-do.
  { key: 'closed', label: 'Closed', counted: false },
]

/** The feed's `status` filter for a strip chip. Closed also lists dropped loops (they carry their own pill). */
export function stripStatusFilter(key: LoopStripKey | null): LoopStatusFilter[] {
  switch (key) {
    case null: return ['active']
    case 'closed': return ['closed', 'dropped']
    default: return [key]
  }
}

export function stripCount(summary: LoopsSummary | null, key: LoopStripKey): number | null {
  if (!summary) return null
  if (key === 'needs_person') return summary.needs_person
  if (key === 'closed') return summary.counts.closed + summary.counts.dropped
  return summary.counts[key]
}

/** Pill colours (design §9.1): needs you amber, stuck red, working blue, review purple, closed grey. */
export const LOOP_PILL_CLASS: Record<LoopDisplayStatus, string> = {
  needs_you: 'border-warning/40 bg-warning/10 text-warning',
  stuck: 'border-danger/40 bg-danger/10 text-danger',
  working: 'border-status-working/40 bg-status-working/10 text-status-working',
  review: 'border-status-ai/40 bg-status-ai/10 text-status-ai',
  closed: 'border-line bg-surface-2 text-fg-2',
  dropped: 'border-line bg-surface-2 text-fg-3',
}

const GROUP_WORDS: Record<LoopCardGroup, string> = {
  needs_you: 'need you',
  working: 'working',
  queued: 'queued',
  review: 'in review',
  done: 'done',
  cancelled: 'cancelled',
}

/** "3 working · 1 in review · 8 done" (zeros left out); "No cards yet" for an empty loop. */
export function cardCountText(c: LoopCardCounts): string {
  const parts = LOOP_CARD_GROUPS.filter(g => c[g] > 0).map(g => `${c[g]} ${g === 'needs_you' && c[g] === 1 ? 'needs you' : GROUP_WORDS[g]}`)
  return parts.length ? parts.join(' · ') : 'No cards yet'
}

export function decisionCountText(n: number): string | null {
  return n > 0 ? `${n} decision${n === 1 ? '' : 's'}` : null
}

/**
 * Who asked, as the feed shows it: the person's name, "High Agency" for a
 * wake-started loop, or where it came from when nobody asked.
 */
export function requesterLabel(l: Pick<LoopFeedItem, 'requested_by' | 'origin_kind'>, viewerId?: number | null): string {
  if (l.requested_by) {
    if (viewerId != null && l.requested_by.id === viewerId) return 'You'
    return l.requested_by.username ?? `User ${l.requested_by.id}`
  }
  switch (l.origin_kind) {
    case 'wake': return 'High Agency'
    case 'import': return 'Imported'
    case 'api': return 'API'
    case 'card': return 'A card'
    case 'decision': return 'A decision'
    default: return 'Started by its bot'
  }
}

/** When the entry last moved: the org feed sorts by any activity, a bot's tab by its own. */
export function entryTime(l: LoopFeedItem, order: 'activity' | 'bot'): string {
  return (order === 'bot' ? l.last_bot_activity_at : l.last_activity_at) ?? l.created_at
}

/** Distinct requesters in a page of loops, for the requester filter. */
export function requestersOf(loops: readonly LoopFeedItem[]): Array<{ id: number; name: string }> {
  const out = new Map<number, string>()
  for (const l of loops) if (l.requested_by && !out.has(l.requested_by.id)) out.set(l.requested_by.id, l.requested_by.username ?? `User ${l.requested_by.id}`)
  return [...out].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
}
