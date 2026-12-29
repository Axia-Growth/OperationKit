import { CardTitleText } from '../CardTitle'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle2, Circle, CircleHelp, Loader, RefreshCw } from 'lucide-react'
import {
  DELIVERY_STATE_WORDS,
  DELIVERY_STEP_LABEL,
  deliveryReasonText,
  deliveryStepText,
  deliverySummary,
  isDeliveryPipeline,
  type DeliveryPipeline,
  type DeliveryStep,
  type DeliveryStepState,
  type LoopDelivery,
} from '../../../../shared/delivery-status'
import { api } from '../../lib/api'
import { formatAbsoluteTime, formatRelativeTime } from '../../lib/format'
import { Button, FOCUS_RING, cn } from '../ui'

/* Shipping pipeline (L-27 B6, obj 902857; audit 2026-12-10 §3.3 and §4.3 item 3):

     ✓ PR merged   ◔ Public repo synced   ○ Live on server

   A merged pull request used to read as "done" while the public sync and the
   deploy were invisible. This shows the three steps in plain words, each one
   done, in progress, not yet or not known, with the time when the server knows
   it. "Live on server" is done only when the commit the server runs contains
   the merge; a step whose source could not be read says "Not known".

   It only shows. Nothing here merges, syncs or deploys anything. Rendered inside
   the verification strip (decision pop-up, loop review panel, board card
   drawer) and, per merged card, in the loop page's Shipping section. */

const STATE_TEXT: Record<DeliveryStepState, string> = {
  done: 'text-sig-ok-text',
  in_progress: 'text-sig-warn-text',
  not_yet: 'text-secondary',
  unknown: 'text-secondary',
}

function StepIcon({ state }: { state: DeliveryStepState }) {
  const cls = cn('mt-0.5 h-4 w-4 shrink-0', STATE_TEXT[state])
  if (state === 'done') return <CheckCircle2 className={cls} aria-hidden="true" />
  if (state === 'in_progress') return <Loader className={cls} aria-hidden="true" />
  if (state === 'unknown') return <CircleHelp className={cls} aria-hidden="true" />
  return <Circle className={cls} aria-hidden="true" />
}

function StepRow({ step, detailed }: { step: DeliveryStep; detailed: boolean }) {
  const reason = deliveryReasonText(step.reason)
  return (
    <li
      data-testid="shipping-step"
      data-step={step.key}
      data-state={step.state}
      aria-label={deliveryStepText(step)}
      className="flex min-w-0 items-start gap-1.5 sm:flex-1 sm:basis-36"
    >
      <StepIcon state={step.state} />
      <div className="flex min-w-0 flex-col">
        <span className="text-body-sm font-medium text-primary">{DELIVERY_STEP_LABEL[step.key]}</span>
        <span className={cn('text-caption', STATE_TEXT[step.state])} data-testid="shipping-step-state">
          {DELIVERY_STATE_WORDS[step.state]}
          {step.state === 'done' && step.at && (
            <span className="text-tertiary" title={formatAbsoluteTime(step.at)}> {formatRelativeTime(step.at)}</span>
          )}
        </span>
        {detailed && reason && <span className="text-caption text-secondary" data-testid="shipping-step-reason">{reason}</span>}
      </div>
    </li>
  )
}

/** The three steps of one pull request. `detailed` adds the plain reason under a step that is not done. */
export function ShippingPipelineView({ pipeline, detailed = false, className }: { pipeline: DeliveryPipeline; detailed?: boolean; className?: string }) {
  return (
    <div data-testid="shipping-pipeline" data-pr={pipeline.pr_number} data-summary={deliverySummary(pipeline)} className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <ol className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-4" aria-label={`Shipping steps for PR ${pipeline.pr_number}: ${deliverySummary(pipeline)}`}>
        {pipeline.steps.map(s => <StepRow key={s.key} step={s} detailed={detailed} />)}
      </ol>
    </div>
  )
}

function isLoopDelivery(v: unknown): v is LoopDelivery {
  const d = v as LoopDelivery | null
  return !!d && Array.isArray(d.cards) && d.cards.every(c => !!c && typeof c.id === 'number' && isDeliveryPipeline(c.delivery))
}

type Load = { kind: 'loading' } | { kind: 'ready'; data: LoopDelivery } | { kind: 'error' } | { kind: 'absent' }

/** Reads `GET /api/loops/:id/delivery`. Re-reads when `refreshKey` changes; `refresh()` asks the sources again. */
export function useLoopDelivery(loopId: number, refreshKey?: string) {
  const [state, setState] = useState<Load>({ kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const seq = useRef(0)
  const load = useCallback((fresh: boolean) => {
    const mine = ++seq.current
    if (fresh) setRefreshing(true)
    return api.get<LoopDelivery>(`/loops/${loopId}/delivery${fresh ? '?refresh=1' : ''}`)
      .then(r => { if (mine === seq.current) setState(isLoopDelivery(r) ? { kind: 'ready', data: r } : { kind: 'absent' }) })
      .catch(() => { if (mine === seq.current) setState({ kind: 'error' }) })
      .finally(() => { if (mine === seq.current) setRefreshing(false) })
  }, [loopId])
  useEffect(() => { void load(false) }, [load, refreshKey])
  return { state, refreshing, refresh: () => void load(true) }
}

/**
 * The loop page's Shipping section: one pipeline per linked card with a merged
 * pull request. Renders nothing while loading, for a loop with no merged pull
 * request, and on an older server.
 */
export function LoopShippingSection({ loopId, refreshKey, className }: { loopId: number; refreshKey?: string; className?: string }) {
  const { state, refreshing, refresh } = useLoopDelivery(loopId, refreshKey)
  if (state.kind === 'loading' || state.kind === 'absent') return null
  if (state.kind === 'error') {
    return (
      <section className={cn('flex flex-wrap items-center gap-2 rounded-xl border border-line-default bg-raised px-4 py-3 text-body-sm text-secondary', className)} data-testid="loop-shipping-error">
        <span role="alert" className="min-w-0 flex-1">The shipping status could not be loaded.</span>
        <Button size="sm" variant="ghost" onClick={refresh} loading={refreshing} className="min-h-11 sm:min-h-0">Try again</Button>
      </section>
    )
  }
  const { cards, more } = state.data
  if (cards.length === 0) return null
  const live = cards.filter(c => c.delivery.steps.some(s => s.key === 'live' && s.state === 'done')).length
  return (
    <section aria-labelledby="loop-shipping-title" className={cn('flex min-w-0 flex-col gap-3', className)} data-testid="loop-shipping">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="loop-shipping-title" className="text-caption font-medium uppercase tracking-eyebrow text-secondary">Shipping</h2>
        <span className="text-caption text-secondary" data-testid="loop-shipping-count">
          {live} of {cards.length} merged {cards.length === 1 ? 'change is' : 'changes are'} live on the server
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={refresh}
          loading={refreshing}
          data-testid="loop-shipping-refresh"
          className="ml-auto min-h-11 text-secondary sm:min-h-0"
          leftIcon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
        >
          Check again
        </Button>
      </div>
      <ul className="flex flex-col gap-2">
        {cards.map(c => (
          <li key={c.id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-line-default bg-raised px-4 py-3" data-testid="loop-shipping-card" data-card-id={c.id}>
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
              <Link to={`/o/${c.id}`} className={cn('min-w-0 break-words text-body-sm font-medium text-primary hover:underline', FOCUS_RING)}>
                <span className="tabular-nums text-secondary">#{c.id}</span> <CardTitleText title={c.title} />
              </Link>
              {c.delivery.pr_url
                ? <a href={c.delivery.pr_url} target="_blank" rel="noopener noreferrer" className={cn('text-caption text-accent-text hover:underline', FOCUS_RING)}>PR {c.delivery.pr_number}</a>
                : <span className="text-caption text-secondary">PR {c.delivery.pr_number}</span>}
            </div>
            <ShippingPipelineView pipeline={c.delivery} detailed />
          </li>
        ))}
      </ul>
      {more > 0 && <p className="text-caption text-tertiary" data-testid="loop-shipping-more">{more} more merged {more === 1 ? 'card is' : 'cards are'} not shown here. Open a card to see its steps.</p>}
    </section>
  )
}
