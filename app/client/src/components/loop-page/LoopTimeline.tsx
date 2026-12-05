import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Bot, ChevronDown, ChevronRight, GitPullRequest, User, Cog } from 'lucide-react'
import { Button } from '../ui'
import { ago } from '../agent-chat/BotLiveStatus'
import { NEEDS_YOU_ROUTE } from '../../lib/routes'
import { eventHeadline, groupTimeline, type LoopEventView } from './loopView'

/** Kinds whose body is the point of the item (shown as text, not just the headline). */
const BODY_KINDS = new Set(['update', 'helper_reply', 'marked_complete', 'sent_back', 'handoff', 'closed', 'dropped', 'reopened', 'stuck', 'unstuck', 'goal_changed'])

function ActorIcon({ type }: { type: string }) {
  const cls = 'h-3.5 w-3.5 shrink-0 text-fg-3'
  if (type === 'bot') return <Bot className={cls} aria-hidden="true" />
  if (type === 'person') return <User className={cls} aria-hidden="true" />
  return <Cog className={cls} aria-hidden="true" />
}

function actorLabel(e: LoopEventView, botName: (slug: string) => string, personName: (id: string) => string): string {
  if (e.actor_type === 'bot') return botName(e.actor)
  if (e.actor_type === 'person') return personName(e.actor)
  return 'System'
}

function EventRow({ e, botName, personName }: { e: LoopEventView; botName: (s: string) => string; personName: (id: string) => string }) {
  const showBody = !!e.body && BODY_KINDS.has(e.kind)
  return (
    <div className="flex min-w-0 gap-2" data-testid="loop-timeline-item" data-kind={e.kind}>
      <ActorIcon type={e.actor_type} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-medium text-fg-1">{actorLabel(e, botName, personName)}</span>
          <span className="text-fg-2">{eventHeadline(e)}</span>
          {e.objective_id != null && !e.hidden_card && (
            <Link to={`/o/${e.objective_id}`} className="font-mono text-accent hover:underline">#{e.objective_id}</Link>
          )}
          {e.decision_id != null && (
            <Link to={NEEDS_YOU_ROUTE} className="text-accent hover:underline">decision #{e.decision_id}</Link>
          )}
          {e.pr_url && (
            <a href={e.pr_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-status-done hover:underline">
              <GitPullRequest className="h-3 w-3" aria-hidden="true" />PR
            </a>
          )}
          <span className="ml-auto shrink-0 text-fg-3" title={e.at}>{ago(e.at)}</span>
        </div>
        {showBody && <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-fg-0 [overflow-wrap:anywhere]">{e.body}</p>}
      </div>
    </div>
  )
}

/**
 * The loop's timeline, newest first (design §9.3 item 6). Card, decision and PR
 * items link to them; mirrored card moves are grouped ("3 cards moved to
 * done"), with the cards one tap away.
 */
export function LoopTimeline({
  events,
  hasMore,
  loadingMore,
  onLoadMore,
  botName,
  personName,
}: {
  events: LoopEventView[]
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
  botName: (slug: string) => string
  personName: (id: string) => string
}) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const items = groupTimeline(events)
  if (items.length === 0) return <p className="text-sm text-fg-3">Nothing has happened on this loop yet.</p>
  return (
    <div className="space-y-3" data-testid="loop-timeline">
      {items.map(item => {
        if (item.type === 'event') return <EventRow key={item.event.id} e={item.event} botName={botName} personName={personName} />
        const expanded = open.has(item.key)
        const first = item.events[0]
        return (
          <div key={item.key} className="flex min-w-0 gap-2" data-testid="loop-timeline-group">
            <Cog className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setOpen(prev => {
                  const next = new Set(prev)
                  if (next.has(item.key)) next.delete(item.key)
                  else next.add(item.key)
                  return next
                })}
                className="flex w-full items-baseline gap-1 text-left text-xs text-fg-2 hover:text-fg-0"
              >
                {expanded ? <ChevronDown className="h-3 w-3 self-center" aria-hidden="true" /> : <ChevronRight className="h-3 w-3 self-center" aria-hidden="true" />}
                <span>{item.events.length} cards {item.to ? `moved to ${item.to}` : 'changed'}</span>
                <span className="ml-auto shrink-0 text-fg-3" title={first.at}>{ago(first.at)}</span>
              </button>
              {expanded && (
                <div className="mt-2 space-y-2 border-l border-line pl-3">
                  {item.events.map(e => <EventRow key={e.id} e={e} botName={botName} personName={personName} />)}
                </div>
              )}
            </div>
          </div>
        )
      })}
      {hasMore && (
        <Button size="sm" variant="ghost" onClick={onLoadMore} loading={loadingMore}>Show older</Button>
      )}
    </div>
  )
}
