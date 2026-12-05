import { Fragment, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { CheckCircle2, Repeat } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { api } from '../../lib/api'
import { loopRoute } from '../../lib/routes'
import { Alert, Button, EmptyState, LoopFeedItem, PageContainer, PageHeader, SectionLabel, Select, Skeleton, StatusChip, cn } from '../ui'
import { ago } from '../agent-chat/BotLiveStatus'
import type { AgentsResponse } from '../agent-chat/types'
import { singleWorkspace } from '../loops/loops-api'
import { requestersOf } from '../loops/loop-view'
import {
  canObserve,
  useLoadMoreSentinel,
  useLoopFeedPages,
  useLoopsEnabled,
  type FeedGroup,
  type PinnedFeedItem,
} from './feed-api'
import { FEED_CHIP, FEED_GROUP_LABEL, cardsText, feedMeta, pinnedAsk, pinnedSummary } from './feed-view'

/* The Feed (obj 902316, Calm redesign 8/9; Operator, 2026-12-05): a top-level page
   that is just loops. It replaced the old org-wide Loops list (/loops now
   redirects here; a loop's own page stays at /loops/<id>).

     Needs a decision  pinned: loops with an open decision, newest first, each
                       with Review (opens the loop, where the decision is
                       answered; card 3's decision pop-up will take over here)
     everything else   open loops, then ready to close, then closed, each by
                       last worked on, most recent first

   Only the first page is fetched; the next one loads as the end of the list
   scrolls into view (IntersectionObserver), never everything at once. Filters:
   owner bot, who asked, Mine. Gated by settings.loops_enabled like every loops
   surface: while it is off the page says so and asks for nothing else. */

const ANY = '__any'

interface BotName {
  name: string
}

/** A modified click (new tab, new window) keeps the browser's own behaviour. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
}

function PinnedLoopRow({ loop, botName, onReview }: { loop: PinnedFeedItem; botName: string; onReview: () => void }) {
  const goal = loop.goal?.trim()
  const when = loop.decision?.created_at ?? loop.last_activity_at ?? loop.created_at
  return (
    <li
      data-testid="feed-pinned-item"
      data-loop={loop.id}
      className="flex items-start gap-3 border-b border-line-default px-1 py-3 last:border-b-0 sm:px-3"
    >
      <div className="min-w-0 flex-1">
        <Link to={loopRoute(loop.id)} className="block truncate text-body-strong text-primary hover:underline focus-visible:underline focus-visible:outline-none">
          {loop.title}
        </Link>
        <p data-testid="loop-goal" className={cn('truncate text-body-sm', goal ? 'text-secondary' : 'italic text-tertiary')}>
          {goal ? `Goal: ${goal}` : 'No goal written yet'}
        </p>
        <p data-testid="feed-pinned-ask" className="truncate text-body-sm text-sig-needs-text">{pinnedAsk(loop)}</p>
        <p className="mt-0.5 truncate text-caption text-tertiary">
          {[botName, cardsText(loop.card_counts.total), ago(when)].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <StatusChip tone="needs" className="hidden sm:inline-flex" />
        <Button variant="secondary" size="sm" onClick={onReview} aria-label={`Review: ${loop.title}`}>
          Review
        </Button>
      </div>
    </li>
  )
}

function FeedSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="flex flex-col">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 border-b border-line-default px-1 py-3 last:border-b-0 sm:px-3">
          <div className="flex items-center gap-3">
            <Skeleton className="h-4 w-2/3 rounded-sm bg-inset" />
            <Skeleton className="ml-auto h-5 w-20 rounded-pill bg-inset" />
          </div>
          <Skeleton className="h-3.5 w-4/5 rounded-sm bg-inset" />
          <Skeleton className="h-3 w-1/2 rounded-sm bg-inset" />
        </div>
      ))}
    </div>
  )
}

/** A titled block: the heading (a literal at each call site, so the app map reads it), then a bordered list. */
function Section({ heading, children, testId }: { heading: ReactNode; children: ReactNode; testId: string }) {
  return (
    <section data-testid={testId} className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2 px-1 sm:px-3">{heading}</div>
      <div className="rounded-lg border border-line-default bg-raised">{children}</div>
    </section>
  )
}

export function FeedPage({ workspace }: { workspace?: string } = {}) {
  const { user } = useAuth()
  const navigate = useNavigate()
  const ws = singleWorkspace(workspace)
  const [ownerBot, setOwnerBot] = useState<string>(ANY)
  const [requester, setRequester] = useState<string>(ANY)
  const [mine, setMine] = useState(false)
  const [bots, setBots] = useState<Map<string, BotName>>(new Map())

  useEffect(() => {
    let live = true
    api.get<AgentsResponse>('/agent-chat/agents')
      .then(r => { if (live) setBots(new Map(r.agents.map(a => [a.slug, { name: a.name }]))) })
      .catch(() => { /* no bot list: rows fall back to the slug */ })
    return () => { live = false }
  }, [])
  const botName = (slug: string) => bots.get(slug)?.name ?? slug

  const enabled = useLoopsEnabled()
  // Nothing is fetched until the switch is known to be on (a 403 while off is console noise).
  const query = useMemo(() => (enabled !== true ? null : {
    workspace: ws,
    ownerBot: ownerBot === ANY ? undefined : ownerBot,
    requestedBy: mine ? ('me' as const) : requester === ANY ? undefined : Number(requester),
  }), [enabled, ws, ownerBot, mine, requester])
  const feed = useLoopFeedPages(query)

  // Requesters seen so far: picking one must not shrink the list to itself.
  const [seenRequesters, setSeenRequesters] = useState<Array<{ id: number; name: string }>>([])
  useEffect(() => {
    setSeenRequesters(prev => {
      const all = new Map(prev.map(r => [r.id, r.name]))
      for (const r of requestersOf([...feed.pinned, ...feed.loops])) all.set(r.id, r.name)
      if (all.size === prev.length) return prev
      return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
    })
  }, [feed.pinned, feed.loops])

  const ownerOptions = useMemo(() => {
    const slugs = new Set<string>([...bots.keys(), ...feed.loops.map(l => l.owner_bot), ...feed.pinned.map(l => l.owner_bot)])
    return [
      { value: ANY, label: 'All bots' },
      ...[...slugs].map(s => ({ value: s, label: bots.get(s)?.name ?? s })).sort((a, b) => a.label.localeCompare(b.label)),
    ]
  }, [bots, feed.loops, feed.pinned])
  const requesterOptions = [
    { value: ANY, label: 'Anyone' },
    ...seenRequesters.filter(r => r.id !== user?.id).map(r => ({ value: String(r.id), label: r.name })),
  ]

  const observe = canObserve()
  const sentinel = useLoadMoreSentinel(feed.loadMore, observe && feed.hasMore && !feed.loadingMore && !feed.moreError, feed.loops.length)

  const off = enabled === false || feed.disabled
  const filtered = ownerBot !== ANY || requester !== ANY || mine
  const firstLoad = feed.loading && feed.loops.length === 0 && feed.pinned.length === 0
  const empty = !feed.loading && !feed.error && feed.loops.length === 0 && feed.pinned.length === 0

  const open = (id: number) => (e: MouseEvent) => {
    if (!plainClick(e)) return
    e.preventDefault()
    navigate(loopRoute(id))
  }

  let lastGroup: FeedGroup | null = null

  return (
    <PageContainer>
      <PageHeader
        title="Feed"
        description="Every loop you can see. Decisions first, then the most recent work, closed loops last."
      />
      {off ? (
        <EmptyState
          icon={<Repeat className="h-5 w-5" />}
          title="Loops are switched off on this install"
          description="An admin turns them on. Until then your bots track work in chat and on the board."
        />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center gap-2" data-testid="feed-filters">
            <Select aria-label="Owner bot" value={ownerBot} onChange={setOwnerBot} options={ownerOptions} className="min-w-0 flex-1 basis-0 sm:w-48 sm:flex-none sm:basis-auto" />
            <Select
              aria-label="Asked by"
              value={mine ? ANY : requester}
              onChange={v => { setMine(false); setRequester(v) }}
              options={requesterOptions}
              className="min-w-0 flex-1 basis-0 sm:w-44 sm:flex-none sm:basis-auto"
            />
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={mine}
              onClick={() => { setMine(m => !m); setRequester(ANY) }}
              className={mine ? 'border-accent-solid bg-accent-tint text-accent-text' : undefined}
            >
              Mine
            </Button>
            {filtered && (
              <Button variant="ghost" size="sm" onClick={() => { setOwnerBot(ANY); setRequester(ANY); setMine(false) }}>
                Clear filters
              </Button>
            )}
          </div>

          {feed.error && feed.loops.length === 0 && feed.pinned.length === 0 ? (
            <Alert tone="alarm" data-testid="feed-error" action={<Button size="sm" onClick={feed.reload}>Try again</Button>}>
              Could not load the feed. {feed.error}
            </Alert>
          ) : firstLoad ? (
            <div data-testid="feed-loading" aria-busy="true" aria-label="Loading the feed" className="rounded-lg border border-line-default bg-raised">
              <FeedSkeleton />
            </div>
          ) : empty ? (
            <EmptyState
              icon={<Repeat className="h-5 w-5" />}
              title={filtered ? 'No loops match these filters' : 'No loops yet'}
              description={filtered ? 'Clear the filters to see every loop.' : 'When you ask a bot for work in chat, it starts a loop and it shows up here.'}
            />
          ) : (
            <>
              {feed.pinned.length > 0 && (
                <Section
                  testId="feed-pinned"
                  heading={(
                    <>
                      <h2 className="text-heading text-primary">Needs a decision</h2>
                      <span className="text-label tabular-nums text-sig-needs-text">{feed.pinnedTotal}</span>
                    </>
                  )}
                >
                  <p className="sr-only">{pinnedSummary(feed.pinnedTotal)}</p>
                  <ul>
                    {feed.pinned.map(l => (
                      <PinnedLoopRow key={l.id} loop={l} botName={botName(l.owner_bot)} onReview={() => navigate(loopRoute(l.id))} />
                    ))}
                  </ul>
                  {feed.pinnedTotal > feed.pinned.length && (
                    <p className="border-t border-line-default px-3 py-2 text-caption text-secondary">
                      Showing the newest {feed.pinned.length} of {feed.pinnedTotal}. Answer some to see the rest.
                    </p>
                  )}
                </Section>
              )}

              {feed.loops.length > 0 && (
                <Section testId="feed-list" heading={<h2 className="text-heading text-primary">Recent work</h2>}>
                  <ul data-testid="feed-loops">
                    {feed.loops.map(l => {
                      const heading = l.group !== lastGroup ? FEED_GROUP_LABEL[l.group] : null
                      lastGroup = l.group
                      const chip = FEED_CHIP[l.display_status]
                      return (
                        <Fragment key={l.id}>
                          {heading && (
                            <li data-testid="feed-group" data-group={l.group} className="border-b border-line-default bg-sidebar px-3 pb-1.5 pt-3 first:rounded-t-lg">
                              <SectionLabel>{heading}</SectionLabel>
                            </li>
                          )}
                          <li data-testid="feed-loop" data-loop={l.id} data-group={l.group} className="border-b border-line-default last:border-b-0">
                            <LoopFeedItem
                              title={l.title}
                              goal={l.goal}
                              tone={chip.tone}
                              statusLabel={chip.label}
                              meta={feedMeta(l, botName(l.owner_bot))}
                              href={loopRoute(l.id)}
                              onOpen={open(l.id)}
                            />
                          </li>
                        </Fragment>
                      )
                    })}
                  </ul>
                </Section>
              )}

              <div ref={sentinel} data-testid="feed-sentinel" aria-hidden="true" className="h-px" />
              {feed.loadingMore && (
                <div data-testid="feed-loading-more" aria-busy="true" aria-label="Loading more loops" className="rounded-lg border border-line-default bg-raised">
                  <FeedSkeleton rows={2} />
                </div>
              )}
              {feed.moreError && (
                <Alert tone="alarm" data-testid="feed-more-error" action={<Button size="sm" onClick={feed.loadMore}>Try again</Button>}>
                  Could not load more loops. {feed.moreError}
                </Alert>
              )}
              {feed.hasMore && !observe && !feed.loadingMore && !feed.moreError && (
                <div className="flex justify-center">
                  <Button variant="secondary" size="sm" onClick={feed.loadMore} data-testid="feed-show-more">Show more loops</Button>
                </div>
              )}
              {!feed.hasMore && !feed.loading && feed.loops.length > 0 && (
                <p data-testid="feed-end" className="flex items-center justify-center gap-1.5 py-2 text-body-sm text-secondary">
                  <CheckCircle2 className="h-4 w-4 text-sig-ok" aria-hidden="true" />
                  You are all caught up
                </p>
              )}
            </>
          )}
        </div>
      )}
    </PageContainer>
  )
}
