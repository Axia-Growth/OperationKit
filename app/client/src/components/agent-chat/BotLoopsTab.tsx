import { useMemo, useState, type MouseEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { Alert, Button, CalmIcon, EmptyState, FOCUS_RING, LoopFeedItem, Skeleton, cn } from '../ui'
import { useLoopFeed, type LoopFeedItem as LoopRow, type LoopsSummary } from '../loops/loops-api'
import { LOOP_CHIP } from '../loop-page/loopView'
import { loopRoute } from '../../lib/routes'
import type { ChatAgentInfo } from './types'
import { BOT_LOOP_SECTIONS, SECTION_PREVIEW, loopRowMeta, sectionCount, splitBySection, type BotLoopSection } from './botLoopsView'
import { LOOP_EXPLAINER } from '../../../../shared/loops'

/* A bot's Loops tab (Calm redesign 5/9, obj 902313; Figma 36:3635; first built in
   obj 902222, docs/design/LOOPS.md §9.2).

     Goals owned by <bot> ........................ [Start a goal]
     A goal is one thing, small or large, that a bot keeps moving until a person signs it off. …
     Ready to close  1                                  View all
       <Loop feed item: title · chip / plain summary / meta>
     Running  2                                         View all
     Closed  2                                          View all
     Helping on                       (another bot owns it; this one helps)

   Every row has a one-line goal under its title (Operator, comment 5). Rows keep the
   server's order: the owner bot's last activity first (the feed sorts by
   last_bot_activity_at when owner_bot is given). Needs you is orange and Ready
   for review violet (comment 9). "View all" opens the whole section in place
   (the org-wide feed at /loops is a separate screen). Read-only: "Start a loop"
   only opens this bot's chat with the words ready, it starts nothing itself. */

const EXPLAINER = `${LOOP_EXPLAINER.what} ${LOOP_EXPLAINER.board}`

export function BotLoopsTab({
  agent,
  workspace,
  summary,
  bots,
  onStartLoop,
}: {
  agent: ChatAgentInfo
  /** One workspace slug, or undefined for every workspace the person can see. */
  workspace?: string
  /** This bot's counts (GET /api/loops/summary?owner_bot=<slug>), read once by the page for the tab itself. */
  summary: LoopsSummary | null
  bots?: ChatAgentInfo[]
  /** Opens this bot's chat ready to ask for a new loop. No button without it. */
  onStartLoop?: () => void
}) {
  const navigate = useNavigate()
  const botName = useMemo(() => {
    const map = new Map((bots ?? []).map(b => [b.slug, b.name]))
    map.set(agent.slug, agent.name)
    return (slug: string) => map.get(slug) ?? slug
  }, [bots, agent])

  const active = useLoopFeed(useMemo(() => ({ workspace, ownerBot: agent.slug, status: ['active' as const] }), [workspace, agent.slug]))
  const closed = useLoopFeed(useMemo(() => ({ workspace, ownerBot: agent.slug, status: ['closed' as const, 'dropped' as const] }), [workspace, agent.slug]))
  const helping = useLoopFeed(useMemo(() => ({ workspace, helperBot: agent.slug, status: ['active' as const] }), [workspace, agent.slug]))

  const split = useMemo(() => splitBySection(active.loops), [active.loops])
  const rows: Record<BotLoopSection, LoopRow[]> = { review: split.review, running: split.running, closed: closed.loops }
  const feedOf = (key: BotLoopSection) => (key === 'closed' ? closed : active)

  const open = (e: MouseEvent, id: number) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
    e.preventDefault()
    navigate(loopRoute(id))
  }

  const firstLoad = active.loading && closed.loading && active.loops.length === 0 && closed.loops.length === 0
  const nothing = !active.loading && !closed.loading && !active.error && !closed.error && active.loops.length === 0 && closed.loops.length === 0

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-6 sm:px-8 sm:py-8" data-testid="bot-loops-tab">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-title text-primary">Goals owned by {agent.name}</h2>
          {onStartLoop && (
            <Button variant="primary" size="sm" leftIcon={<Plus className="h-4 w-4" aria-hidden="true" />} onClick={onStartLoop} data-testid="bot-loops-start">
              Start a goal
            </Button>
          )}
        </div>
        <p className="max-w-prose text-body-sm text-secondary">{EXPLAINER}</p>
      </header>

      {firstLoad ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading goals">
          {[0, 1, 2].map(i => <Skeleton key={i} className="h-16 w-full rounded-md" />)}
        </div>
      ) : nothing ? (
        <EmptyState
          compact
          icon={<CalmIcon name="loops" />}
          title={`${agent.name} owns no goals yet`}
          description="When you ask this agent for work, it starts a goal and tracks the work there."
        />
      ) : (
        BOT_LOOP_SECTIONS.map(s => (
          <LoopSection
            key={s.key}
            id={`bot-loops-${s.key}`}
            title={s.title}
            empty={s.empty}
            count={sectionCount(s.key, summary, rows[s.key].length)}
            loops={rows[s.key]}
            feed={feedOf(s.key)}
            meta={l => loopRowMeta(l)}
            onOpen={open}
          />
        ))
      )}

      {(helping.loops.length > 0 || helping.error) && (
        <LoopSection
          id="bot-loops-helping"
          testId="bot-loops-helping"
          title="Helping on"
          note={`Goals another agent owns where ${agent.name} helps.`}
          empty="Not helping on any goal."
          count={helping.loops.length}
          loops={helping.loops}
          feed={helping}
          meta={l => [botName(l.owner_bot), ...loopRowMeta(l)]}
          onOpen={open}
        />
      )}
    </div>
  )
}

type Feed = Pick<ReturnType<typeof useLoopFeed>, 'loading' | 'error' | 'hasMore' | 'loadingMore' | 'loadMore'>

function LoopSection({
  id,
  testId,
  title,
  note,
  empty,
  count,
  loops,
  feed,
  meta,
  onOpen,
}: {
  id: string
  testId?: string
  title: string
  note?: string
  empty: string
  count: number
  loops: LoopRow[]
  feed: Feed
  meta: (l: LoopRow) => string[]
  onOpen: (e: MouseEvent, id: number) => void
}) {
  const [all, setAll] = useState(false)
  const shown = all ? loops : loops.slice(0, SECTION_PREVIEW)
  const more = loops.length > SECTION_PREVIEW || count > loops.length || feed.hasMore
  const headingId = `${id}-title`
  return (
    <section aria-labelledby={headingId} data-testid={testId ?? id} data-section={id} className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <h3 id={headingId} className="text-heading text-primary">{title}</h3>
        <span className="text-label tabular-nums text-secondary" data-testid="bot-loops-count">{count}</span>
        {more && (
          <button
            type="button"
            aria-expanded={all}
            aria-controls={`${id}-list`}
            onClick={() => setAll(v => !v)}
            className={cn('ml-auto rounded-sm text-label text-accent-text hover:underline', FOCUS_RING)}
          >
            {all ? 'Show fewer' : 'View all'}
          </button>
        )}
      </div>
      {note && <p className="text-body-sm text-secondary">{note}</p>}
      {feed.error && loops.length === 0 ? (
        <Alert tone="alarm">{feed.error}</Alert>
      ) : feed.loading && loops.length === 0 ? (
        <Skeleton className="h-16 w-full rounded-md" />
      ) : loops.length === 0 ? (
        <p className="py-2 text-body-sm text-tertiary">{empty}</p>
      ) : (
        <ul id={`${id}-list`} className="flex flex-col border-t border-line-default" data-testid="loop-list">
          {shown.map(l => {
            const chip = LOOP_CHIP[l.display_status]
            return (
              <li key={l.id} data-loop={l.id} data-status={l.display_status} className="border-b border-line-default last:border-b-0">
                <LoopFeedItem
                  title={l.title}
                  summary={l.plain_summary}
                  tone={chip.tone}
                  statusLabel={chip.label}
                  meta={meta(l)}
                  href={loopRoute(l.id)}
                  onOpen={e => onOpen(e, l.id)}
                  className="border-b-0"
                />
              </li>
            )
          })}
        </ul>
      )}
      {all && feed.hasMore && (
        <div className="flex justify-center pt-2">
          <Button variant="secondary" size="sm" loading={feed.loadingMore} onClick={() => void feed.loadMore()}>Show older goals</Button>
        </div>
      )}
    </section>
  )
}
