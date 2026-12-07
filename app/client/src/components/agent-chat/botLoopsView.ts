import type { LoopFeedItem, LoopsSummary } from '../loops/loops-api'
import { ago } from './BotLiveStatus'

/* Pure rules for a bot's Loops tab (Calm redesign 5/9, obj 902313; Figma 36:3635).
   The tab groups the loops a bot owns into three sections, each a list of Loop
   feed items with a one-line goal under the title (Operator, comment 5):
     Ready to close  the owner bot marked it complete, waiting for a person
     Running         open: needs you, stuck or working
     Closed          closed or dropped
   No React here, so the tests read the rules directly. Every status still comes
   from the server's `display_status`; nothing here re-decides it. */

export type BotLoopSection = 'review' | 'running' | 'closed'

export const BOT_LOOP_SECTIONS: ReadonlyArray<{ key: BotLoopSection; title: string; empty: string }> = [
  { key: 'review', title: 'Ready to close', empty: 'Nothing is waiting for you to close.' },
  { key: 'running', title: 'Running', empty: 'No loops are running.' },
  { key: 'closed', title: 'Closed', empty: 'No closed loops yet.' },
]

/** Rows a section shows before "View all". */
export const SECTION_PREVIEW = 3

export function sectionOf(l: Pick<LoopFeedItem, 'display_status'>): BotLoopSection {
  if (l.display_status === 'review') return 'review'
  if (l.display_status === 'closed' || l.display_status === 'dropped') return 'closed'
  return 'running'
}

/** Split one page of loops into the three sections, keeping the server's order (last bot activity first). */
export function splitBySection(loops: readonly LoopFeedItem[]): Record<BotLoopSection, LoopFeedItem[]> {
  const out: Record<BotLoopSection, LoopFeedItem[]> = { review: [], running: [], closed: [] }
  for (const l of loops) out[sectionOf(l)].push(l)
  return out
}

/** The count next to a section title: the server's summary when it is known, else what is loaded. */
export function sectionCount(key: BotLoopSection, summary: LoopsSummary | null, loaded: number): number {
  if (!summary) return loaded
  const c = summary.counts
  if (key === 'review') return c.review
  if (key === 'closed') return c.closed + c.dropped
  return c.needs_you + c.stuck + c.working
}

export function cardsText(n: number): string {
  if (n <= 0) return 'No cards yet'
  return `${n} card${n === 1 ? '' : 's'}`
}

function parse(iso: string): Date {
  return new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
}

/** "9:41 AM" today, "Yesterday", a weekday within the week ("Tue"), else "Dec 1". */
export function shortWhen(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const d = parse(iso)
  if (Number.isNaN(d.getTime())) return ''
  const today = new Date(now)
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const day = 86_400_000
  if (d.getTime() >= startOfToday) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.getTime() >= startOfToday - day) return 'Yesterday'
  if (d.getTime() >= startOfToday - 6 * day) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/** "last: opened PR #998": the first line of the latest update, kept short. */
export function lastStep(l: Pick<LoopFeedItem, 'latest_update'>, max = 60): string | null {
  const line = l.latest_update?.body?.split('\n').map(s => s.trim()).find(Boolean)
  if (!line) return null
  const short = line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
  return `last: ${short.charAt(0).toLowerCase()}${short.slice(1)}`
}

/**
 * The meta line under a loop's goal, as parts joined with " · ".
 *   Ready to close  Marked complete · 4 cards · 8:12 AM
 *   Running         3 cards · last: opened PR #998 · 12m ago
 *                   Waiting on your decision · 40m ago   (needs you, with a decision)
 *   Closed          Closed · Tue  /  Dropped · Tue
 * The feed row carries no "closed by", so a closed row says only when.
 */
export function loopRowMeta(l: LoopFeedItem, now = Date.now()): string[] {
  const section = sectionOf(l)
  if (section === 'review') {
    return ['Marked complete', cardsText(l.card_counts.total), shortWhen(l.completed_at ?? l.last_bot_activity_at ?? l.updated_at, now)].filter(Boolean)
  }
  if (section === 'closed') {
    return [l.display_status === 'dropped' ? 'Dropped' : 'Closed', shortWhen(l.closed_at ?? l.updated_at, now)].filter(Boolean)
  }
  const when = l.last_bot_activity_at ?? l.last_activity_at ?? l.created_at
  const parts: Array<string | null> = []
  if (l.display_status === 'needs_you') {
    if (l.open_decisions > 0) parts.push(l.open_decisions === 1 ? 'Waiting on your decision' : `${l.open_decisions} decisions wait on you`)
    else if (l.card_counts.needs_you > 0) parts.push(`${l.card_counts.needs_you} card${l.card_counts.needs_you === 1 ? ' needs' : 's need'} you`)
    else parts.push('Waiting on you')
  } else if (l.display_status === 'stuck') {
    parts.push(l.stuck_reason ? `Stuck: ${l.stuck_reason}` : 'Stuck')
  }
  parts.push(cardsText(l.card_counts.total))
  if (l.display_status === 'working') parts.push(lastStep(l))
  parts.push(when ? ago(when, now) : null)
  return parts.filter((p): p is string => !!p)
}
