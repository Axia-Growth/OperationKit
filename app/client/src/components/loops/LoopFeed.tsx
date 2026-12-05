import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, Repeat } from 'lucide-react'
import type { LoopDisplayStatus } from '@operationkit/shared'
import { Alert, Button, EmptyState, Skeleton, cn } from '../ui'
import { AgentAvatar } from '../agent-chat/ChatItems'
import { ago } from '../agent-chat/BotLiveStatus'
import type { AgentColour } from '../agent-chat/types'
import { loopRoute } from '../../lib/routes'
import type { LoopFeedItem, LoopsSummary } from './loops-api'
import {
  LOOP_PILL_CLASS,
  LOOP_STRIP,
  cardCountText,
  decisionCountText,
  entryTime,
  requesterLabel,
  stripCount,
  type LoopStripKey,
} from './loop-view'

/* The loops feed pieces shared by the org-wide feed (/loops) and a bot's Loops
   tab (obj 902222, design §9.1 / §9.2): the status strip, one entry, and the
   list with its empty / loading / "load more" states. Read-only. */

/** What an entry needs to draw a bot. */
export interface BotLook {
  name: string
  avatar: string
  colour: AgentColour
}

export type BotLookup = (slug: string) => BotLook

/** A bot the page does not know (removed, or the bot list did not load): its slug, in grey. */
export function fallbackBot(slug: string): BotLook {
  return { name: slug, avatar: slug.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?', colour: 'grey' }
}

export function LoopStatusPill({ status, label, className }: { status: LoopDisplayStatus; label: string; className?: string }) {
  return (
    <span
      data-testid="loop-status-pill"
      data-status={status}
      className={cn('inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium leading-none', LOOP_PILL_CLASS[status], className)}
    >
      {label}
    </span>
  )
}

/** "Needs you N · Waiting for review N · Stuck N · Working N · Closed": one tap filters, a second clears. */
export function LoopStatusStrip({
  summary,
  value,
  onChange,
  label = 'Filter loops by status',
}: {
  summary: LoopsSummary | null
  value: LoopStripKey | null
  onChange: (next: LoopStripKey | null) => void
  label?: string
}) {
  return (
    <div role="group" aria-label={label} data-testid="loop-status-strip" className="-mx-1 flex flex-wrap items-center gap-1.5 px-1">
      {LOOP_STRIP.map(chip => {
        const n = chip.counted ? stripCount(summary, chip.key) : null
        const on = value === chip.key
        const attention = chip.key === 'needs_person' && (n ?? 0) > 0
        return (
          <button
            key={chip.key}
            type="button"
            aria-pressed={on}
            data-strip={chip.key}
            onClick={() => onChange(on ? null : chip.key)}
            className={cn(
              'inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors duration-fast ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 sm:min-h-0',
              on ? 'border-line-strong bg-surface-selected text-fg-0' : 'border-line bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-0',
            )}
          >
            <span>{chip.label}</span>
            {n != null && (
              <span className={cn('tabular-nums font-medium', attention ? 'text-warning' : on ? 'text-fg-0' : 'text-fg-1')}>{n}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}

function PersonDot({ name }: { name: string }) {
  return (
    <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-full border border-line bg-surface-3 text-xs font-semibold text-fg-1">
      {name.trim()[0]?.toUpperCase() ?? '?'}
    </span>
  )
}

function EntryShell({ children, loop }: { children: ReactNode; loop: LoopFeedItem }) {
  return (
    <Link
      to={loopRoute(loop.id)}
      data-testid="loop-entry"
      data-loop={loop.id}
      className={cn('block rounded-lg border border-line bg-surface-1 p-3 sm:p-4', 'transition-colors duration-fast ease-out hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60')}
    >
      {children}
    </Link>
  )
}

/**
 * One loop in a feed (design §9.1): who asked → the owner bot (+ helpers) and
 * the status pill on one row; the title and goal; the latest update (two
 * lines) with its time; card counts and open decisions. It opens the loop page
 * (/loops/<id>, card 7).
 */
export function LoopEntry({
  loop,
  bot,
  viewerId,
  order = 'activity',
  showOwner = true,
}: {
  loop: LoopFeedItem
  bot: BotLookup
  viewerId?: number | null
  /** Which time the entry shows: any activity (org feed) or the owner bot's own (bot tab). */
  order?: 'activity' | 'bot'
  showOwner?: boolean
}) {
  const owner = bot(loop.owner_bot)
  const who = requesterLabel(loop, viewerId)
  const update = loop.latest_update
  const decisions = decisionCountText(loop.open_decisions)
  const when = entryTime(loop, order)
  return (
    <EntryShell loop={loop}>
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-fg-1" data-testid="loop-asker">
          {loop.requested_by ? <PersonDot name={loop.requested_by.username ?? who} /> : <Repeat className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />}
          <span className="min-w-0 truncate font-medium">{who}</span>
          {showOwner && (
            <>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-label="asked" />
              <AgentAvatar agent={owner} size="sm" className="h-6 w-6 rounded-md" />
              <span className="min-w-0 truncate text-fg-1" data-testid="loop-owner">{owner.name}</span>
            </>
          )}
          {loop.helpers.length > 0 && (
            <span className="flex shrink-0 items-center" aria-label={`Helpers: ${loop.helpers.map(h => bot(h).name).join(', ')}`} data-testid="loop-helpers">
              <span aria-hidden="true" className="mr-1 text-xs text-fg-3">with</span>
              <span className="flex -space-x-1.5">
              {loop.helpers.slice(0, 3).map(h => (
                <AgentAvatar key={h} agent={bot(h)} size="sm" className="h-6 w-6 rounded-md ring-2 ring-surface-1" />
              ))}
              </span>
              {loop.helpers.length > 3 && <span className="pl-1 text-xs text-fg-3">+{loop.helpers.length - 3}</span>}
            </span>
          )}
        </div>
        <LoopStatusPill status={loop.display_status} label={loop.status_label} />
      </div>

      <h3 className="mt-2 text-base font-medium text-fg-0">
        <span className="mr-1.5 font-mono text-sm text-fg-3">{loop.ref}</span>
        {loop.title}
      </h3>
      <p className="mt-0.5 truncate text-sm text-fg-2" title={loop.goal}>{loop.goal}</p>

      {update?.body ? (
        <div className="mt-2 rounded-md bg-surface-2 px-2.5 py-1.5" data-testid="loop-latest-update">
          <p className="line-clamp-2 whitespace-pre-line text-sm text-fg-1">{update.body}</p>
          <p className="mt-0.5 text-xs text-fg-3">{update.actor_type === 'bot' ? bot(update.actor).name : 'Update'} · {ago(update.at)}</p>
        </div>
      ) : loop.display_status === 'stuck' && loop.stuck_reason ? (
        <p className="mt-2 text-sm text-danger">{loop.stuck_reason}</p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-2">
        <span data-testid="loop-card-counts">{cardCountText(loop.card_counts)}</span>
        {decisions && <span className="font-medium text-warning" data-testid="loop-decisions">{decisions}</span>}
        <span className="ml-auto text-fg-3">{ago(when)}</span>
      </div>
    </EntryShell>
  )
}

/** The list with its states. The caller owns the query; this only draws. */
export function LoopList({
  loops,
  loading,
  error,
  hasMore,
  loadingMore,
  onLoadMore,
  bot,
  viewerId,
  order,
  showOwner,
  emptyTitle,
  emptyText,
}: {
  loops: LoopFeedItem[]
  loading: boolean
  error: string | null
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  bot: BotLookup
  viewerId?: number | null
  order?: 'activity' | 'bot'
  showOwner?: boolean
  emptyTitle: string
  emptyText?: string
}) {
  if (error && loops.length === 0) return <Alert tone="alarm">{error}</Alert>
  if (loading && loops.length === 0) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading loops">
        {[0, 1, 2].map(i => <Skeleton key={i} className="h-32 w-full rounded-lg" />)}
      </div>
    )
  }
  if (loops.length === 0) {
    return <EmptyState compact icon={<Repeat className="h-5 w-5" />} title={emptyTitle} description={emptyText} />
  }
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-3" data-testid="loop-list">
        {loops.map(l => (
          <li key={l.id}>
            <LoopEntry loop={l} bot={bot} viewerId={viewerId} order={order} showOwner={showOwner} />
          </li>
        ))}
      </ul>
      {error && <Alert tone="alarm">{error}</Alert>}
      {hasMore && (
        <div className="flex justify-center">
          <Button variant="secondary" size="sm" loading={loadingMore} onClick={onLoadMore}>Show older loops</Button>
        </div>
      )}
    </div>
  )
}
