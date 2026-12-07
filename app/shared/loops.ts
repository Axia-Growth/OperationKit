/**
 * Loops (obj 902217, card 1 of docs/design/LOOPS.md).
 *
 * A loop is a bot-owned project with ONE goal in ONE workspace. It holds the
 * board cards that do the work; exactly one bot owns it; a person closes it.
 * This file holds the shapes every surface shares and the ONE rule that turns
 * a loop into the status a person sees: {@link loopDisplayStatus}. The server,
 * the feed, the bot tab, the loop page and the nav badge all call it, so every
 * count agrees (design §4, §9).
 *
 * Pure: no DB, no Node APIs, safe for the client bundle.
 */
import { needsYouReasons, type NeedsYouInput } from './bot-work.js'

/** Stored lifecycle (design §4). */
export const LOOP_STATES = ['open', 'review', 'closed', 'dropped'] as const
export type LoopState = (typeof LOOP_STATES)[number]

export const LOOP_HEALTH = ['ok', 'stuck'] as const
export type LoopHealth = (typeof LOOP_HEALTH)[number]

/** Where the request that started a loop came from (`loops.origin_kind`). */
export const LOOP_ORIGIN_KINDS = ['chat', 'card', 'decision', 'wake', 'api', 'manual', 'import'] as const
export type LoopOriginKind = (typeof LOOP_ORIGIN_KINDS)[number]

/** Timeline item kinds (`loop_events.kind`, design §3). */
export const LOOP_EVENT_KINDS = [
  'created',
  'update',
  'card_linked',
  'card_unlinked',
  'card_status',
  'decision_raised',
  'decision_answered',
  'helper_added',
  'helper_removed',
  'helper_reply',
  'handoff',
  'goal_changed',
  'marked_complete',
  'sent_back',
  'closed',
  'dropped',
  'reopened',
  'stuck',
  'unstuck',
] as const
export type LoopEventKind = (typeof LOOP_EVENT_KINDS)[number]

export const LOOP_ACTOR_TYPES = ['person', 'bot', 'system'] as const
export type LoopActorType = (typeof LOOP_ACTOR_TYPES)[number]

/** An `update` / `helper_reply` body: empty or longer than this is refused. */
export const LOOP_UPDATE_MAX_CHARS = 2000
/** `origin_excerpt`: the quoted asking message is cut to this length. */
export const LOOP_ORIGIN_EXCERPT_MAX_CHARS = 1000

/**
 * Who may move a loop between stored states (design §4). Only the owner bot
 * marks complete; only a person closes, sends back, drops or reopens. Nothing
 * auto-closes.
 */
export const LOOP_TRANSITIONS: ReadonlyArray<{ action: LoopAction; from: readonly LoopState[]; to: LoopState; by: 'owner_bot' | 'person' }> = [
  { action: 'complete', from: ['open'], to: 'review', by: 'owner_bot' },
  { action: 'close', from: ['review'], to: 'closed', by: 'person' },
  { action: 'send_back', from: ['review'], to: 'open', by: 'person' },
  { action: 'drop', from: ['open', 'review'], to: 'dropped', by: 'person' },
  { action: 'reopen', from: ['closed', 'dropped'], to: 'open', by: 'person' },
]
export type LoopAction = 'complete' | 'close' | 'send_back' | 'drop' | 'reopen'

export function loopTransition(action: LoopAction, from: LoopState): LoopState | null {
  const t = LOOP_TRANSITIONS.find(x => x.action === action)
  return t && t.from.includes(from) ? t.to : null
}

/** The status shown for a loop. Derived, never stored. */
export const LOOP_DISPLAY_STATUSES = ['needs_you', 'stuck', 'working', 'review', 'closed', 'dropped'] as const
export type LoopDisplayStatus = (typeof LOOP_DISPLAY_STATUSES)[number]

export const LOOP_DISPLAY_LABELS: Record<LoopDisplayStatus, string> = {
  needs_you: 'Needs you',
  stuck: 'Stuck',
  working: 'Working',
  review: 'Complete, waiting for review',
  closed: 'Closed',
  dropped: 'Dropped',
}

export interface LoopDisplayInput {
  state: LoopState
  health?: LoopHealth | null
  /** Open decisions on the loop itself or on any linked card. */
  open_decisions?: number
  /**
   * The linked cards, as the shared needs-you rule reads them. A card for which
   * `needsYouReasons()` is not empty makes the loop need the person.
   */
  cards?: readonly NeedsYouInput[]
  /** Alternative to `cards` when the caller already counted them (e.g. in SQL). */
  cards_needing_person?: number
}

/**
 * The ONE display-status rule (design §4 table). First match wins:
 *
 * | status    | rule |
 * |-----------|------|
 * | needs_you | open, and an open decision on the loop or a linked card, or a linked card whose needsYouReasons() is not empty |
 * | stuck     | open, and health = 'stuck' |
 * | working   | everything else that is open |
 * | review    | state review |
 * | closed    | state closed |
 * | dropped   | state dropped |
 */
export function loopDisplayStatus(l: LoopDisplayInput): LoopDisplayStatus {
  if (l.state === 'review') return 'review'
  if (l.state === 'closed') return 'closed'
  if (l.state === 'dropped') return 'dropped'
  if ((l.open_decisions ?? 0) > 0) return 'needs_you'
  if ((l.cards_needing_person ?? 0) > 0) return 'needs_you'
  if (l.cards?.some(c => needsYouReasons(c).length > 0)) return 'needs_you'
  if (l.health === 'stuck') return 'stuck'
  return 'working'
}

/**
 * The label for a display status. `needs_you` names the person the loop needs
 * ("Needs Dana"), or reads "Needs you" when the viewer IS that person or no
 * name is known.
 */
export function loopStatusLabel(status: LoopDisplayStatus, opts: { personName?: string | null; viewerIsPerson?: boolean } = {}): string {
  if (status === 'needs_you') {
    const name = opts.personName?.trim()
    return !name || opts.viewerIsPerson ? 'Needs you' : `Needs ${name}`
  }
  return LOOP_DISPLAY_LABELS[status]
}

/** Loops that ask something of a person: the nav badge and the "Needs you" strip count. */
export function loopNeedsPerson(status: LoopDisplayStatus): boolean {
  return status === 'needs_you' || status === 'review'
}

/** `L-<id>`: a loop number never reads as a card number. */
export function formatLoopId(id: number): string {
  return `L-${id}`
}

/** Accepts `12`, `"12"`, `"L-12"`, `"l12"`; anything else is null. */
export function parseLoopId(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null
  if (typeof v !== 'string') return null
  const m = /^\s*(?:L-?)?(\d{1,12})\s*$/i.exec(v)
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** One outcome line of "mark complete": a part of the goal and its evidence. */
export interface LoopOutcome {
  criterion: string
  evidence: string
  card_ids?: number[]
  pr_urls?: string[]
}

/** A `loops` row as stored. */
export interface LoopRow {
  id: number
  workspace: string
  title: string
  goal: string
  context: string | null
  state: LoopState
  owner_bot: string
  requested_by_user_id: number | null
  origin_kind: LoopOriginKind
  origin_ref: string | null
  origin_excerpt: string | null
  origin_why: string | null
  completed_at: string | null
  completion_summary: string | null
  completion_outcomes: string | null
  closed_at: string | null
  closed_by_user_id: number | null
  close_note: string | null
  sent_back_count: number
  last_bot_activity_at: string | null
  last_activity_at: string | null
  health: LoopHealth
  stuck_reason: string | null
  stuck_since: string | null
  created_at: string
  updated_at: string
}

/** A `loop_events` row as stored. */
export interface LoopEventRow {
  id: number
  loop_id: number
  at: string
  actor_type: LoopActorType
  actor: string
  kind: LoopEventKind
  body: string | null
  objective_id: number | null
  decision_id: number | null
  pr_url: string | null
  meta: string | null
}

/**
 * How a linked card is counted on a feed row and grouped on the loop page
 * (design §9.1 "3 working · 1 in review · 8 done", §9.3 groups). A card that
 * needs a person (its `needsYouReasons()` is not empty) is counted there first.
 */
export const LOOP_CARD_GROUPS = ['needs_you', 'bots_handling', 'working', 'queued', 'review', 'done', 'cancelled'] as const
export type LoopCardGroup = (typeof LOOP_CARD_GROUPS)[number]

/**
 * obj 902432: `botsHandling` = the bots are sorting out a hiccup on the card
 * (`botsHandlingOf` in bot-work.ts: reviewer could not verify, a review retry,
 * the owner bot's own review, a CI-cost note). It is shown — never hidden —
 * as its own "Bots handling" group, and it never makes the loop need a person.
 */
export function loopCardGroup(status: string, needsPerson: boolean, botsHandling = false): LoopCardGroup {
  if (status === 'cancelled') return 'cancelled'
  if (needsPerson) return 'needs_you'
  if (botsHandling && status !== 'done') return 'bots_handling'
  if (status === 'done') return 'done'
  if (status === 'queue') return 'queued'
  if (status === 'ai_review' || status === 'review') return 'review'
  return 'working'
}

export type LoopCardCounts = Record<LoopCardGroup, number> & { total: number }

export function emptyLoopCardCounts(): LoopCardCounts {
  return { needs_you: 0, bots_handling: 0, working: 0, queued: 0, review: 0, done: 0, cancelled: 0, total: 0 }
}

/**
 * The `status` filter of the loops feed (`GET /api/loops?status=`): a display
 * status, or `active` (open + review, the default), `open` (stored state open,
 * any display status), `needs_person` (needs_you + review: the nav badge) or
 * `all`.
 */
export const LOOP_STATUS_FILTERS = [...LOOP_DISPLAY_STATUSES, 'active', 'open', 'needs_person', 'all'] as const
export type LoopStatusFilter = (typeof LOOP_STATUS_FILTERS)[number]

/** Does a loop with this stored state and display status pass the filter? */
export function loopMatchesStatusFilter(filter: LoopStatusFilter, state: LoopState, status: LoopDisplayStatus): boolean {
  switch (filter) {
    case 'all': return true
    case 'active': return state === 'open' || state === 'review'
    case 'open': return state === 'open'
    case 'needs_person': return loopNeedsPerson(status)
    default: return status === filter
  }
}

// ── Wire contracts for GET /api/loops, /api/loops/summary, and /api/loops/feed (F26) ──

/** Latest update row attached to a loop feed item. */
export interface LoopLatestUpdate {
  id: number
  at: string
  actor_type: string
  actor: string
  kind: string
  body: string | null
}

/** One feed row (`LoopFeedRow` in services/loops/feed.ts, `LoopFeedItem` in loops-api.ts). */
export interface LoopFeedItem {
  id: number
  ref: string
  url: string
  workspace: string
  title: string
  goal: string
  state: LoopState
  display_status: LoopDisplayStatus
  status_label: string
  health: LoopHealth
  stuck_reason: string | null
  owner_bot: string
  helpers: string[]
  requested_by: { id: number; username: string | null } | null
  origin_kind: LoopOriginKind
  card_counts: LoopCardCounts
  open_decisions: number
  latest_update: LoopLatestUpdate | null
  last_activity_at: string | null
  last_bot_activity_at: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  closed_at: string | null
}
export type LoopFeedRow = LoopFeedItem

export interface LoopsFeedPage {
  loops: LoopFeedItem[]
  next_before: string | null
}

/** One bot's loop counts in the summary (obj 902315). */
export interface BotLoopCounts {
  /** Open + review loops. */
  active: number
  needs_you: number
  review: number
  /** Closed loops (by stored state). Dropped loops are not counted. */
  closed: number
}

export interface LoopsSummary {
  workspace: string | null
  counts: Record<LoopDisplayStatus, number>
  /** needs_you + review: the nav badge. */
  needs_person: number
  /** Open + review loops counted (closed/dropped are counted separately below, by stored state). */
  active: number
  truncated: boolean
  /**
   * obj 902315: the same counts split by owner bot (chat slug), for the bot
   * list's "3 loops" / "1 needs you" label. Absent on an older server.
   */
  by_owner?: Record<string, BotLoopCounts>
}
export type LoopSummary = LoopsSummary

/** The three groups of the paged Feed list, in order (obj 902316). */
export const FEED_GROUPS = ['active', 'review', 'closed'] as const
export type FeedGroup = (typeof FEED_GROUPS)[number]

export interface FeedDecisionRef {
  id: number
  question: string
  created_at: string | null
}

export interface PinnedFeedItem extends LoopFeedItem {
  /** The newest open decision this person may open; null = only on cards they cannot open. */
  decision: FeedDecisionRef | null
}
export type PinnedFeedRow = PinnedFeedItem

export interface PagedFeedItem extends LoopFeedItem {
  group: FeedGroup
}
export type PagedFeedRow = PagedFeedItem

export interface LoopFeedPageResponse {
  /** First page only (no cursor); null on later pages. */
  pinned: PinnedFeedItem[] | null
  /** Every loop that needs a decision, even past PINNED_MAX. First page only. */
  pinned_total: number | null
  loops: PagedFeedItem[]
  next_cursor: string | null
  limit: number
}
export type PagedFeed = LoopFeedPageResponse
