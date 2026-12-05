import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, ChevronRight, History } from 'lucide-react'
import {
  OWN_ANSWER_CHOICE,
  chosenLabel,
  stackAfterAnswer,
  stackMove,
  type DecidedHistoryItem,
  type DecisionView,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { useAuth } from '../../context/AuthContext'
import { loopRoute, FEED_ROUTE } from '../../lib/routes'
import { Alert, DecisionItem, LoopFeedItem, Skeleton, type ChipTone } from '../ui'
import { ago, clock } from '../agent-chat/BotLiveStatus'
import { DecisionBriefing } from './DecisionBriefing'
import { DecisionPopup, AUTO_ADVANCE_MS, whoAsked, type QueueItem } from './DecisionPopup'
import { LoopChip } from '../loop-page/LoopChip'
import { useLoopFeed, useLoopsSummary, type LoopFeedItem as LoopRow } from '../loops/loops-api'
import { ChiefOfStaffBox, useChatBots } from './ChiefOfStaffBox'
import { decisionWhat, displayName, greeting, cardsText, lastActionText, loopCardTotal, summaryLine } from './home-view'

export { AUTO_ADVANCE_MS }

/* Needs you — the home of the Calm redesign (obj 902311, card 3/9; Figma
   "Home / Needs you" 35:2, dark 70:3085, Clay 70:3213; phone 38:2).

     Good morning, Operator
     3 decisions need you. 2 loops are ready to close. 4 are running.
     Decisions 3        each tied to its LOOP: question, one-line what,
                        bot · loop: name · when, orange Needs you, Review
     Ready to close 2   loops their bot marked complete: violet Ready for review + goal
     Running 4          loops at work: goal line + the last action
     To General · it hands your request to the right bot   [box]

   Review opens the decision pop-up (DecisionPopup), never the chat (Operator,
   comment 1). Data: GET /api/decisions/queue (unchanged, obj 901084) and the
   loops feed GET /api/loops?status=… (obj 902222). Ready to close and Running
   exist only while settings.loops_enabled is on; with loops off the home is
   the decisions list. Token classes only, so light, dark and Clay all match. */

interface QueueResponse {
  items: QueueItem[]
  count: number
  cleared: number
}

const POLL_MS = 30_000
/** Rows per section before "View all". */
export const HOME_ROWS = 5

function SectionHead({ title, count, action, id }: { title: string; count?: number; action?: ReactNode; id: string }) {
  return (
    <div className="flex items-center gap-2 pb-1">
      <h2 id={id} className="text-heading text-primary">{title}</h2>
      {typeof count === 'number' && count > 0 && (
        <span className="inline-grid h-5 min-w-5 place-items-center rounded-pill bg-inset px-1.5 text-caption font-medium tabular text-secondary">{count}</span>
      )}
      {action && <span className="ml-auto">{action}</span>}
    </div>
  )
}

function ViewAll({ href, onClick, label }: { href?: string; onClick?: (e: MouseEvent<Element>) => void; label?: string }) {
  const cls = 'rounded-sm text-label text-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus'
  return href
    ? <a href={href} onClick={onClick} className={cls}>{label ?? 'View all'}</a>
    : <button type="button" onClick={onClick} className={cls}>{label ?? 'View all'}</button>
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="border-b border-line-default px-1 py-3 text-body-sm text-tertiary sm:px-3">{children}</p>
}

/** The chip a loop row shows: violet Ready for review, accent Working, amber Stuck / orange Needs you. */
export function loopTone(l: Pick<LoopRow, 'display_status'>): ChipTone {
  switch (l.display_status) {
    case 'review': return 'review'
    case 'needs_you': return 'needs'
    case 'stuck': return 'warn'
    case 'working': return 'working'
    case 'closed': return 'ok'
    default: return 'neutral'
  }
}

/** Plain left click → in-app navigation; modified clicks keep the real link. */
function inApp(navigate: (to: string) => void, to: string) {
  return (e: MouseEvent<Element>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(to)
  }
}

export function NeedsYouPage({ autoAdvanceMs = AUTO_ADVANCE_MS, pollMs = POLL_MS }: { autoAdvanceMs?: number; pollMs?: number }) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [items, setItems] = useState<QueueItem[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  const [answered, setAnswered] = useState(0)
  const [cleared, setCleared] = useState(0)
  const [allDecisions, setAllDecisions] = useState(false)

  const load = useCallback(async (): Promise<QueueItem[] | null> => {
    try {
      const r = await api.get<QueueResponse>('/decisions/queue')
      setItems(r.items)
      setLoadError(null)
      if (r.cleared) setCleared(c => c + r.cleared)
      return r.items
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load what needs you')
      return null
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Keep the list fresh while the person is looking at it (not while a decision is open).
  useEffect(() => {
    if (openId != null) return
    const t = setInterval(() => void load(), pollMs)
    return () => clearInterval(t)
  }, [load, pollMs, openId])

  // Loops: asked only while they are on (the summary hook probes the switch first).
  const { summary, enabled: loopsOn } = useLoopsSummary()
  const ready = useLoopFeed(loopsOn ? { status: ['review'], limit: HOME_ROWS } : null)
  const running = useLoopFeed(loopsOn ? { status: ['working', 'stuck'], limit: HOME_ROWS } : null)
  const bots = useChatBots()
  const botName = (slug: string) => bots.agents.find(a => a.slug === slug)?.name ?? slug

  const ids = useMemo(() => (items ?? []).map(i => i.decision.id), [items])
  const open = items?.find(i => i.decision.id === openId) ?? null
  const position = open ? ids.indexOf(open.decision.id) + 1 : 0

  // The open decision left the queue (answered elsewhere, went stale): close the pop-up.
  useEffect(() => {
    if (openId != null && items && !open) setOpenId(null)
  }, [openId, items, open])

  const updateDecision = useCallback((d: DecisionView) => {
    setItems(prev => (prev ?? []).map(i => (i.decision.id === d.id ? { ...i, decision: d } : i)))
  }, [])

  /** After a result: reload, then show the decision that was behind the answered one (or close). */
  const advance = useCallback(async (answeredId: number) => {
    const before = ids
    const fresh = (await load()) ?? []
    const next = stackAfterAnswer(before, answeredId, fresh.map(i => i.decision.id))
    setOpenId(next)
  }, [ids, load])

  const move = useCallback((dir: 'next' | 'prev') => {
    setOpenId(id => stackMove(ids, id, dir))
  }, [ids])

  const decisionsCount = items?.length ?? 0
  const readyCount = summary?.counts.review ?? ready.loops.length
  const runningCount = summary ? summary.counts.working + summary.counts.stuck : running.loops.length
  const name = user ? displayName(user.username) : ''
  const shown = allDecisions ? items ?? [] : (items ?? []).slice(0, HOME_ROWS)

  const loopRows = (rows: LoopRow[], kind: 'ready' | 'running') =>
    rows.map(l => {
      const owner = botName(l.owner_bot)
      const total = loopCardTotal(l)
      const meta = kind === 'ready'
        ? [`${owner} marked it complete`, cardsText(total), l.completed_at ? clockOrAgo(l.completed_at) : null]
        : [owner, cardsText(total), lastActionText(l), l.last_activity_at ? ago(l.last_activity_at) : null]
      return (
        <LoopFeedItem
          key={l.id}
          title={l.title}
          goal={l.goal}
          tone={loopTone(l)}
          statusLabel={l.display_status === 'review' ? 'Ready for review' : l.status_label}
          meta={meta}
          href={loopRoute(l.id)}
          onOpen={inApp(navigate, loopRoute(l.id))}
        />
      )
    })

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div data-testid="page-scroller" className="relative min-h-0 flex-1 overflow-y-auto overflow-x-clip">
        <div className="mx-auto w-full min-w-0 max-w-[760px] px-4 py-6 sm:px-6 sm:py-10">
          <header className="mb-8">
            <h1 data-testid="home-greeting" className="text-title text-primary sm:text-page-title">
              {greeting()}{name ? `, ${name}` : ''}
            </h1>
            <p data-testid="home-summary" className="mt-1 text-body text-secondary">
              {items === null
                ? 'Checking what needs you…'
                : summaryLine({ decisions: decisionsCount, ready: readyCount, running: runningCount, loopsOn: loopsOn === true })}
            </p>
          </header>

          {/* ── Decisions ── */}
          <section aria-labelledby="home-decisions" data-testid="home-decisions" className="mb-8">
            <SectionHead
              id="home-decisions"
              title="Decisions"
              count={decisionsCount}
              action={decisionsCount > HOME_ROWS ? (
                <ViewAll label={allDecisions ? 'Show fewer' : 'View all'} onClick={() => setAllDecisions(v => !v)} />
              ) : undefined}
            />
            <div className="border-t border-line-default">
              {items === null ? (
                loadError ? (
                  <Alert tone="alarm" className="mt-3">
                    {loadError}{' '}
                    <button type="button" className="ml-1 text-accent-text hover:underline" onClick={() => void load()}>Try again</button>
                  </Alert>
                ) : (
                  <div className="space-y-2 py-3" aria-busy="true" aria-label="Loading what needs you">
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                  </div>
                )
              ) : decisionsCount === 0 ? (
                <div data-testid="stack-empty">
                  <EmptyLine>
                    {answered > 0
                      ? `Nothing needs you right now. You answered ${answered} decision${answered === 1 ? '' : 's'}.`
                      : 'Nothing needs you right now. When a bot needs you to decide something, it lands here.'}
                  </EmptyLine>
                  {cleared > 0 && (
                    <p className="px-1 py-2 text-caption text-tertiary sm:px-3">{cleared} stale ask{cleared === 1 ? ' was' : 's were'} cleared: the work finished, so no answer was needed.</p>
                  )}
                </div>
              ) : (
                shown.map(i => {
                  const d = i.decision
                  const where = i.loop ? `loop: ${i.loop.title}` : i.card ? `card #${i.card.id} ${i.card.title}` : null
                  return (
                    <DecisionItem
                      key={d.id}
                      question={d.briefing.question || 'A decision is waiting'}
                      summary={decisionWhat(d) || undefined}
                      meta={[whoAsked(i), where ?? '', ago(d.created_at)]}
                      onReview={() => setOpenId(d.id)}
                    />
                  )
                })
              )}
            </div>
          </section>

          {loopsOn === true && (
            <>
              {/* ── Ready to close ── */}
              <section aria-labelledby="home-ready" data-testid="home-ready" className="mb-8">
                <SectionHead id="home-ready" title="Ready to close" count={readyCount} action={readyCount > 0 ? <ViewAll href={FEED_ROUTE} onClick={inApp(navigate, FEED_ROUTE)} /> : undefined} />
                <div className="border-t border-line-default">
                  {ready.loading && ready.loops.length === 0 ? (
                    <div className="py-3"><Skeleton className="h-14 w-full" /></div>
                  ) : ready.error ? (
                    <EmptyLine>{ready.error}</EmptyLine>
                  ) : ready.loops.length === 0 ? (
                    <EmptyLine>No loops are waiting for you to close them.</EmptyLine>
                  ) : loopRows(ready.loops, 'ready')}
                </div>
              </section>

              {/* ── Running ── */}
              <section aria-labelledby="home-running" data-testid="home-running" className="mb-8">
                <SectionHead id="home-running" title="Running" count={runningCount} action={runningCount > 0 ? <ViewAll href={FEED_ROUTE} onClick={inApp(navigate, FEED_ROUTE)} /> : undefined} />
                <div className="border-t border-line-default">
                  {running.loading && running.loops.length === 0 ? (
                    <div className="py-3"><Skeleton className="h-14 w-full" /></div>
                  ) : running.error ? (
                    <EmptyLine>{running.error}</EmptyLine>
                  ) : running.loops.length === 0 ? (
                    <EmptyLine>No loops are running.</EmptyLine>
                  ) : loopRows(running.loops, 'running')}
                </div>
              </section>
            </>
          )}

          <RecentDecisions refreshKey={answered} />
        </div>
      </div>

      {/* ── To General (Operator, comment 3) ── */}
      <div className="shrink-0 border-t border-line-default bg-canvas">
        <div className="mx-auto w-full max-w-[760px] px-4 py-3 sm:px-6 sm:py-4">
          <ChiefOfStaffBox bots={bots} />
        </div>
      </div>

      <DecisionPopup
        item={open}
        position={position}
        total={ids.length}
        onClose={() => setOpenId(null)}
        onMove={move}
        onDecided={() => setAnswered(n => n + 1)}
        onAdvance={advance}
        onDecisionChange={updateDecision}
        autoAdvanceMs={autoAdvanceMs}
      />
    </div>
  )
}

/** "9:41 AM" today, else "Dec 3". */
function clockOrAgo(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  if (Number.isNaN(d.getTime())) return ''
  return d.toDateString() === new Date().toDateString() ? clock(iso) : ago(iso)
}

interface HistoryItem extends DecidedHistoryItem {
  card: (NonNullable<DecidedHistoryItem['card']> & { bot_name?: string | null }) | null
  loop?: (NonNullable<DecidedHistoryItem['loop']> & { owner_bot_name?: string | null }) | null
}

/**
 * "Your recent decisions" (obj 901139). Operator approved a decision, found it again
 * under his previous decisions, and it only said "Decided" with no way back to the
 * card. Each row here names the card, links its thread, and opens to the full
 * briefing, the choice (or own answer), the outcome line and every link it
 * mentioned (the PRs of a "merge these PRs" ask).
 */
export function RecentDecisions({ refreshKey = 0, limit = 15 }: { refreshKey?: number; limit?: number }) {
  const [items, setItems] = useState<HistoryItem[] | null>(null)
  const [openId, setOpenId] = useState<number | null>(null)
  useEffect(() => {
    let alive = true
    api
      .get<{ items: HistoryItem[] }>(`/decisions/queue/history?limit=${limit}`)
      .then(r => { if (alive) setItems(r.items) })
      .catch(() => { if (alive) setItems([]) })
    return () => { alive = false }
  }, [refreshKey, limit])
  if (!items?.length) return null
  const replace = (d: DecisionView) => setItems(prev => (prev ?? []).map(i => (i.decision.id === d.id ? { ...i, decision: d } : i)))
  return (
    <section className="mb-4" aria-labelledby="recent-decisions-title" data-testid="recent-decisions">
      <h2 id="recent-decisions-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <History className="h-4 w-4 text-tertiary" aria-hidden="true" /> Your recent decisions
      </h2>
      <ul className="divide-y divide-line-default border-y border-line-default">
        {items.map(i => {
          const d = i.decision
          const open = openId === d.id
          const label = d.chosen === OWN_ANSWER_CHOICE ? 'Own answer' : (chosenLabel(d.briefing, d.chosen) ?? 'Decided')
          return (
            <li key={d.id} data-testid="recent-decision" data-decision-id={d.id}>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={`recent-${d.id}`}
                onClick={() => setOpenId(open ? null : d.id)}
                className="flex w-full min-w-0 items-start gap-2 px-1 py-2.5 text-left hover:bg-hover sm:px-3"
              >
                {open ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />}
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm text-fg-0">{d.briefing.question || 'No question given'}</span>
                  <span className="mt-0.5 block truncate text-xs text-fg-2">
                    {label}{i.card ? <> · <span className="font-mono">#{i.card.id}</span> {i.card.title}</> : null}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-fg-3">{ago(d.decided_at ?? d.updated_at)}</span>
              </button>
              {/* obj 902223: the loop chip sits outside the toggle button (a link inside a button is invalid). */}
              {(i.loop || d.loop_id != null) && (
                <div className="-mt-1 pb-2 pl-9 pr-3">
                  <LoopChip id={i.loop?.id ?? (d.loop_id as number)} title={i.loop?.title ?? null} testId="recent-loop-chip" />
                </div>
              )}
              {open && (
                <div id={`recent-${d.id}`} className="px-3 pb-3">
                  <DecisionBriefing decision={d} onChange={replace} botName={i.card?.bot_name ?? i.card?.bot ?? i.loop?.owner_bot_name ?? i.loop?.owner_bot ?? undefined} compact />
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
