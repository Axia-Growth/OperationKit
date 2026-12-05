import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowRightLeft, MessageSquareQuote, RotateCcw, Users, XCircle } from 'lucide-react'
import type { DecisionView } from '@operationkit/shared'
import { Button, EmptyState, Field, Modal, PageContainer, PageHeader, Select, Skeleton, Textarea } from '../ui'
import { toast } from '../ui/Toaster'
import { BotAvatarMini } from '../BotAvatarMini'
import { ago } from '../agent-chat/BotLiveStatus'
import { DecisionBriefing } from '../decisions/DecisionBriefing'
import { notifyNeedsYouChanged } from '../decisions/DecisionQA'
import { useWebSocket } from '../../hooks/useWebSocket'
import { api, ApiError } from '../../lib/api'
import { avatarKey, useBotAvatars, type BotAvatarInfo } from '../../lib/botAvatars'
import { formatLoopId, parseLoopId } from '../../../../shared/loops'
import { forgetCardLoops } from './cardLoops'
import { LoopCardsSection } from './LoopCardsSection'
import { LoopReviewPanel } from './LoopReviewPanel'
import { LoopStatusPill } from './LoopStatusPill'
import { LoopTimeline } from './LoopTimeline'
import { originLink, type LoopDetail, type LoopEventView } from './loopView'

/* The loop page, /loops/:id (obj 902223, card 7 of docs/design/LOOPS.md §9.3).

   Top to bottom: header (L-12 · title · status · owner bot with Hand off ·
   helpers) → the review view when the loop waits for sign-off (§9.4) → asked by
   (the quoted request and the bot's "why") → goal and context → needs you (open
   decisions and cards that need a person) → cards (grouped, live) → timeline.

   Reads `GET /api/loops/:id`. Live: a linked card's `objective_updated`
   broadcast refetches (debounced), plus a slow poll. Close / send back / drop /
   reopen are browser-only person actions (§10.2); the server decides who may,
   `viewer.can_close` only hides buttons that would be refused. Nothing here
   turns loops on: with `loops_enabled` off every read is 403 and the page says
   so. */

type PersonAction = 'close' | 'send-back' | 'drop' | 'reopen'

const ACTION_TEXT: Record<PersonAction, { title: string; button: string; noteLabel: string; noteRequired: boolean; done: string }> = {
  close: { title: 'Close this loop', button: 'Close loop', noteLabel: 'Note (optional)', noteRequired: false, done: 'Loop closed' },
  'send-back': { title: 'Send this loop back', button: 'Send back', noteLabel: 'What is still missing?', noteRequired: true, done: 'Sent back to the bot' },
  drop: { title: 'Drop this loop', button: 'Drop loop', noteLabel: 'Why is this not being done?', noteRequired: true, done: 'Loop dropped' },
  reopen: { title: 'Reopen this loop', button: 'Reopen', noteLabel: 'Note (optional)', noteRequired: false, done: 'Loop reopened' },
}

const POLL_MS = 30_000

function humanError(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong'
}

export function LoopPage() {
  const params = useParams<{ id: string }>()
  const loopId = parseLoopId(params.id ?? '')
  const [detail, setDetail] = useState<LoopDetail | null>(null)
  const [error, setError] = useState<{ status: number; message: string } | null>(null)
  const [decisions, setDecisions] = useState<DecisionView[]>([])
  const [older, setOlder] = useState<LoopEventView[]>([])
  const [olderCursor, setOlderCursor] = useState<number | null | undefined>(undefined)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [action, setAction] = useState<PersonAction | null>(null)
  const [handoff, setHandoff] = useState(false)
  const bots = useBotAvatars()

  const load = useCallback(async () => {
    if (!loopId) return
    try {
      const d = await api.get<LoopDetail>(`/loops/${loopId}`)
      setDetail(d)
      setError(null)
      if (d.decisions.length > 0) {
        try {
          const r = await api.get<{ decisions: DecisionView[] }>(`/decisions?loop_id=${loopId}`)
          const open = new Set(d.decisions.map(x => x.id))
          setDecisions((r.decisions ?? []).filter(x => x.state === 'open' && open.has(x.id)))
        } catch {
          setDecisions([])
        }
      } else {
        setDecisions([])
      }
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      setError({ status, message: humanError(e) })
    }
  }, [loopId])

  useEffect(() => {
    setDetail(null)
    setOlder([])
    setOlderCursor(undefined)
    void load()
    const t = setInterval(() => { void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [load])

  // Live card status (design §9.3): refetch when a linked card changes.
  const cardIds = useMemo(() => new Set((detail?.cards ?? []).map(c => c.id)), [detail])
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (refetchTimer.current) clearTimeout(refetchTimer.current) }, [])
  useWebSocket(msg => {
    if (msg.type !== 'objective_updated') return
    const id = (msg.payload as { id?: number } | undefined)?.id
    if (id == null || !cardIds.has(id)) return
    if (refetchTimer.current) clearTimeout(refetchTimer.current)
    refetchTimer.current = setTimeout(() => { void load() }, 800)
  }, detail?.workspace)

  const botInfo = useCallback((slug: string): BotAvatarInfo | null => bots.get(avatarKey(slug)) ?? null, [bots])
  const botName = useCallback((slug: string) => botInfo(slug)?.name ?? slug, [botInfo])
  const personName = useCallback((id: string) => {
    if (detail?.requested_by && String(detail.requested_by.id) === id) return detail.requested_by.username ?? 'The person who asked'
    if (detail?.closed_by && String(detail.closed_by.id) === id) return detail.closed_by.username ?? 'A person'
    return 'A person'
  }, [detail])

  async function loadOlder() {
    if (!detail) return
    const cursor = olderCursor === undefined ? detail.timeline.next_before : olderCursor
    if (cursor == null) return
    setLoadingOlder(true)
    try {
      const r = await api.get<{ events: LoopEventView[]; next_before: number | null }>(`/loops/${detail.id}/timeline?before=${cursor}`)
      setOlder(prev => [...prev, ...r.events])
      setOlderCursor(r.next_before)
    } catch (e) {
      toast.error('Could not load older items', { description: humanError(e) })
    } finally {
      setLoadingOlder(false)
    }
  }

  const header = (title: string) => (
    <PageHeader title={title} breadcrumbs={[{ label: 'Loops' }, { label: title }]} />
  )

  if (!loopId) {
    return (
      <PageContainer>
        {header('Loop')}
        <EmptyState title="That is not a loop number" description="Loop links look like /loops/12." />
      </PageContainer>
    )
  }

  if (!detail) {
    return (
      <PageContainer>
        {header(formatLoopId(loopId))}
        {error ? (
          <div role="alert" data-testid="loop-page-error" className="rounded-md border border-line bg-surface-1 px-4 py-6 text-center text-sm text-fg-1">
            {error.status === 404
              ? `Loop ${formatLoopId(loopId)} was not found, or you cannot see it.`
              : error.status === 403
                ? `Loops are not available to you here: ${error.message}`
                : <>Could not load the loop: {error.message} <button type="button" className="ml-1 text-accent hover:underline" onClick={() => void load()}>Try again</button></>}
          </div>
        ) : (
          <div className="space-y-3" aria-busy="true" aria-label="Loading the loop">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        )}
      </PageContainer>
    )
  }

  const d = detail
  const owner = botInfo(d.owner_bot)
  const canEdit = !!d.viewer?.can_edit && (d.state === 'open' || d.state === 'review')
  const canClose = !!d.viewer?.can_close
  const origin = originLink(d.origin_ref, d.owner_bot)
  const lastGoalChange = (d.goal_changes ?? []).at(-1)
  const cardsNeedingPerson = d.cards.filter(c => c.group === 'needs_you')
  const timeline = [...d.timeline.events, ...older]
  const hasMore = (olderCursor === undefined ? d.timeline.next_before : olderCursor) != null

  return (
    <PageContainer>
      {/* 1. Header: L-12 · title · status pill, then owner (Hand off), helpers. */}
      <section className="mb-5" data-testid="loop-header" data-loop-id={d.id}>
        <PageHeader
          className="mb-2 sm:mb-2"
          breadcrumbs={[{ label: 'Loops' }, { label: d.ref }]}
          title={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono text-base font-normal text-fg-3">{d.ref}</span>
              <span className="min-w-0 break-words">{d.title}</span>
              <LoopStatusPill status={d.display_status} label={d.status_label} />
            </span>
          }
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-2">
          <span className="inline-flex items-center gap-1" data-testid="loop-owner">
            {owner && <BotAvatarMini info={owner} />}
            Owner: <Link to={`/chat/${encodeURIComponent(d.owner_bot)}`} className="text-fg-1 hover:text-accent">{botName(d.owner_bot)}</Link>
          </span>
          {canEdit && (
            <Button size="xs" variant="ghost" leftIcon={<ArrowRightLeft className="h-3 w-3" />} onClick={() => setHandoff(true)} data-testid="loop-handoff-open">Hand off</Button>
          )}
          {d.helpers.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1" data-testid="loop-helpers">
              <Users className="h-3 w-3 text-fg-3" aria-hidden="true" /> Helpers:
              {d.helpers.map(h => {
                const info = botInfo(h)
                return <span key={h} className="inline-flex items-center gap-1">{info && <BotAvatarMini info={info} />}{botName(h)}</span>
              })}
            </span>
          )}
          <span className="text-fg-3">{d.workspace}</span>
          {d.health === 'stuck' && d.stuck_reason && d.state === 'open' && <span className="text-danger">Stuck: {d.stuck_reason}</span>}
          {canClose && (d.state === 'open' || d.state === 'review') && (
            <Button size="xs" variant="ghost" leftIcon={<XCircle className="h-3 w-3" />} onClick={() => setAction('drop')} className="ml-auto" data-testid="loop-drop-open">Drop</Button>
          )}
        </div>
        {(d.state === 'closed' || d.state === 'dropped') && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-2/60 px-3 py-2 text-sm text-fg-1" data-testid="loop-ended">
            <span>
              {d.state === 'closed' ? 'Closed' : 'Dropped'}
              {d.closed_by?.username ? ` by ${d.closed_by.username}` : ''}
              {d.closed_at ? ` ${ago(d.closed_at)}` : ''}
              {d.close_note ? `: ${d.close_note}` : '.'}
            </span>
            {canClose && (
              <Button size="sm" leftIcon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setAction('reopen')} className="ml-auto" data-testid="loop-reopen-open">Reopen</Button>
            )}
          </div>
        )}
      </section>

      {/* Review view (§9.4): above everything else while the loop waits for sign-off. */}
      {d.state === 'review' && (
        <LoopReviewPanel detail={d} ownerName={botName(d.owner_bot)} onClose={() => setAction('close')} onSendBack={() => setAction('send-back')} />
      )}

      {/* 2. Asked by */}
      <section className="mb-5 rounded-lg border border-line bg-surface-1 p-4" aria-labelledby="loop-asked-title" data-testid="loop-asked-by">
        <h2 id="loop-asked-title" className="flex flex-wrap items-center gap-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">
          <MessageSquareQuote className="h-3.5 w-3.5" aria-hidden="true" />
          {d.requested_by ? `Asked by ${d.requested_by.username ?? 'a person'}` : d.origin_kind === 'wake' ? 'Started by High Agency' : 'Started by the bot'}
          <span className="font-normal normal-case tracking-normal">· {ago(d.created_at)}</span>
        </h2>
        {d.origin_excerpt ? (
          <blockquote className="mt-2 whitespace-pre-wrap break-words border-l-2 border-line pl-3 text-sm text-fg-0">{d.origin_excerpt}</blockquote>
        ) : (
          <p className="mt-2 text-sm text-fg-3">No request text was kept.</p>
        )}
        {origin && <Link to={origin.to} className="mt-1 inline-block text-xs text-accent hover:underline" data-testid="loop-origin-link">{origin.label}</Link>}
        {d.origin_why && <p className="mt-2 text-sm text-fg-2"><span className="text-fg-3">Why, as {botName(d.owner_bot)} read it:</span> {d.origin_why}</p>}
      </section>

      {/* 3. Goal and context */}
      <section className="mb-6" aria-labelledby="loop-goal-title" data-testid="loop-goal">
        <h2 id="loop-goal-title" className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Goal</h2>
        <p className="mt-1 whitespace-pre-wrap break-words text-lg font-medium leading-snug text-fg-0">{d.goal}</p>
        {lastGoalChange && (
          <details className="mt-1 text-xs text-fg-2" data-testid="loop-goal-changed">
            <summary className="cursor-pointer select-none hover:text-fg-0">
              Goal changed by {lastGoalChange.actor_type === 'bot' ? botName(lastGoalChange.actor) : personName(lastGoalChange.actor)} on {new Date(lastGoalChange.at).toLocaleDateString()}
              {(d.goal_changes ?? []).length > 1 ? ` (${(d.goal_changes ?? []).length} changes)` : ''}
            </summary>
            <ol className="mt-1 space-y-1 border-l border-line pl-3">
              {(d.goal_changes ?? []).map(g => (
                <li key={g.id}><span className="text-fg-3">Before {new Date(g.at).toLocaleDateString()}:</span> <span className="whitespace-pre-wrap text-fg-1">{g.old_goal}</span></li>
              ))}
            </ol>
          </details>
        )}
        {d.context && <p className="mt-3 whitespace-pre-wrap break-words text-sm text-fg-1">{d.context}</p>}
      </section>

      {/* 4. Needs you: hidden when empty */}
      {(decisions.length > 0 || cardsNeedingPerson.length > 0) && (
        <section className="mb-6" aria-labelledby="loop-needs-title" data-testid="loop-needs-you">
          <h2 id="loop-needs-title" className="mb-2 text-sm font-semibold text-fg-0">Needs you</h2>
          <div className="space-y-3">
            {decisions.map(dec => (
              <div key={dec.id} data-testid="loop-decision" data-decision-id={dec.id}>
                <DecisionBriefing
                  decision={dec}
                  botName={botName(dec.agent_slug ?? d.owner_bot)}
                  onChange={next => {
                    setDecisions(prev => prev.map(x => (x.id === next.id ? next : x)))
                    if (next.state !== 'open') { notifyNeedsYouChanged(); void load() }
                  }}
                />
              </div>
            ))}
            {cardsNeedingPerson.length > 0 && (
              <ul className="divide-y divide-line-soft rounded-lg border border-line bg-surface-1">
                {cardsNeedingPerson.map(c => (
                  <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                    <Link to={`/o/${c.id}`} className="min-w-0 flex-1 truncate text-fg-0 hover:text-accent"><span className="font-mono text-fg-3">#{c.id}</span> {c.title}</Link>
                    <span className="text-xs text-fg-2">{c.needs_you.map(r => r.replace(/_/g, ' ')).join(', ')}</span>
                    <Link to={`/o/${c.id}`} className="text-xs text-accent hover:underline">Open card</Link>
                  </li>
                ))}
              </ul>
            )}
            {d.hidden_decisions > 0 && (
              <p className="text-xs text-fg-3">{d.hidden_decisions} open decision{d.hidden_decisions === 1 ? '' : 's'} on cards you cannot open.</p>
            )}
          </div>
        </section>
      )}

      {/* 5. Cards */}
      <div className="mb-6">
        <LoopCardsSection loopId={d.id} cards={d.cards} hiddenCards={d.hidden_cards} canEdit={canEdit} onChanged={() => void load()} />
      </div>

      {/* 6. Timeline */}
      <section aria-labelledby="loop-timeline-title" className="mb-6">
        <h2 id="loop-timeline-title" className="mb-2 text-sm font-semibold text-fg-0">Timeline</h2>
        <LoopTimeline events={timeline} hasMore={hasMore} loadingMore={loadingOlder} onLoadMore={() => void loadOlder()} botName={botName} personName={personName} />
      </section>

      {action && (
        <PersonActionModal
          loop={d}
          action={action}
          onCancel={() => setAction(null)}
          onDone={next => {
            setAction(null)
            forgetCardLoops(d.cards.map(c => c.id))
            if (next) setDetail(prev => (prev ? { ...prev, ...next, viewer: prev.viewer } : prev))
            notifyNeedsYouChanged()
            void load()
          }}
        />
      )}
      {handoff && (
        <HandoffModal
          loop={d}
          bots={bots}
          onCancel={() => setHandoff(false)}
          onDone={() => { setHandoff(false); void load() }}
        />
      )}
    </PageContainer>
  )
}

function PersonActionModal({ loop, action, onCancel, onDone }: {
  loop: LoopDetail
  action: PersonAction
  onCancel: () => void
  onDone: (next: Partial<LoopDetail> | null) => void
}) {
  const t = ACTION_TEXT[action]
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (t.noteRequired && !note.trim()) { setError('A note is required, so the bot knows what to do next.'); return }
    setBusy(true)
    setError(null)
    try {
      const r = await api.post<{ loop?: Partial<LoopDetail> }>(`/loops/${loop.id}/${action}`, { note: note.trim() || undefined })
      toast.success(`${t.done}: ${loop.ref}`)
      onDone(r?.loop ?? null)
    } catch (err) {
      setError(humanError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onCancel} labelledBy="loop-action-title" size="md">
      <form noValidate onSubmit={e => void submit(e)} className="p-5" data-testid="loop-action-modal" data-action={action}>
        <h2 id="loop-action-title" className="text-base font-semibold text-fg-0">{t.title}</h2>
        <p className="mt-1 text-sm text-fg-2">{loop.ref} {loop.title}</p>
        <div className="mt-4">
          <Field label={t.noteLabel} required={t.noteRequired}>
            <Textarea rows={3} value={note} onChange={e => setNote(e.target.value)} autoFocus data-testid="loop-action-note" />
          </Field>
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant={action === 'drop' ? 'danger' : 'primary'} loading={busy} data-testid="loop-action-submit">{t.button}</Button>
        </div>
      </form>
    </Modal>
  )
}

function HandoffModal({ loop, bots, onCancel, onDone }: {
  loop: LoopDetail
  bots: Map<string, BotAvatarInfo>
  onCancel: () => void
  onDone: () => void
}) {
  const options = useMemo(() => {
    const seen = new Map<string, BotAvatarInfo>()
    for (const b of bots.values()) if (b.slug !== loop.owner_bot && !seen.has(b.slug)) seen.set(b.slug, b)
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).map(b => ({ value: b.slug, label: b.name }))
  }, [bots, loop.owner_bot])
  const [toBot, setToBot] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!toBot) { setError('Pick the bot that takes over.'); return }
    setBusy(true)
    setError(null)
    try {
      await api.post(`/loops/${loop.id}/handoff`, { to_bot: toBot, note: note.trim() || undefined })
      toast.success(`${loop.ref} handed off`)
      onDone()
    } catch (err) {
      setError(humanError(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onCancel} labelledBy="loop-handoff-title" size="md">
      <form noValidate onSubmit={e => void submit(e)} className="p-5" data-testid="loop-handoff-modal">
        <h2 id="loop-handoff-title" className="text-base font-semibold text-fg-0">Hand off {loop.ref}</h2>
        <p className="mt-1 text-sm text-fg-2">The new owner runs the loop from here. The current owner stays on as a helper.</p>
        <div className="mt-4 space-y-3">
          <Field label="New owner">
            <Select value={toBot} onChange={v => setToBot(v)} options={options} placeholder="Pick a bot" />
          </Field>
          <Field label="Note for the new owner (optional)">
            <Textarea rows={3} value={note} onChange={e => setNote(e.target.value)} />
          </Field>
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy}>Hand off</Button>
        </div>
      </form>
    </Modal>
  )
}

export default LoopPage
