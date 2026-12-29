/**
 * Workspace scorecard (obj 904923): three read-only numbers for the last 7
 * days, each with an arrow against the 7 days before. Lower is better for all
 * three, so a down arrow is green and an up arrow is amber.
 */
import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import {
  formatScorecardDuration,
  formatScorecardRate,
  type ScorecardMetric,
  type WorkspaceScorecard as Scorecard,
} from '../../../../shared/workspace-scorecard'
import { SettingsSection, Skeleton } from '../ui'
import { api } from '../../lib/api'

function isScorecard(value: unknown): value is Scorecard {
  return !!value && typeof value === 'object' && 'rollback_rate' in value && 'request_to_done_ms' in value && 'step_in_rate' in value
}

function Tile({ id, label, hint, metric, format, unit }: {
  id: string
  label: string
  hint: string
  metric: ScorecardMetric
  format: (value: number) => string
  unit: (count: number) => string
}) {
  const hasData = metric.current !== null
  return (
    <div data-testid={`scorecard-${id}`} className="rounded-md border border-line bg-surface-1 px-3 py-2.5">
      <div className="text-xs font-medium text-fg-2">{label}</div>
      {!hasData && <div className="mt-1 text-sm text-fg-3">No data yet</div>}
      {hasData && (
        <>
          <div className="mt-1 flex items-center gap-1.5">
            <span className="font-display text-lg font-semibold text-fg-0">{format(metric.current as number)}</span>
            {metric.direction === 'up' && (
              <span data-testid={`scorecard-${id}-arrow`} data-direction="up" className="inline-flex items-center text-warning">
                <ArrowUp className="h-4 w-4" aria-hidden />
                <span className="sr-only">Up from the 7 days before</span>
              </span>
            )}
            {metric.direction === 'down' && (
              <span data-testid={`scorecard-${id}-arrow`} data-direction="down" className="inline-flex items-center text-signal-verify">
                <ArrowDown className="h-4 w-4" aria-hidden />
                <span className="sr-only">Down from the 7 days before</span>
              </span>
            )}
          </div>
          <div className="mt-0.5 text-xs text-fg-3">
            {unit(metric.current_count)}
            {metric.previous !== null && ` · ${metric.direction === 'same' ? 'same as' : 'was'} ${format(metric.previous)} the 7 days before`}
          </div>
        </>
      )}
      <div className="mt-1 text-xs text-fg-3">{hint}</div>
    </div>
  )
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function WorkspaceScorecard({ slug }: { slug: string }) {
  const [card, setCard] = useState<Scorecard | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    setCard(null)
    setFailed(false)
    Promise.resolve()
      .then(() => api.get<unknown>(`/admin/workspaces/${slug}/scorecard`))
      .then(value => {
        if (!live) return
        if (isScorecard(value)) setCard(value)
        else setFailed(true)
      })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [slug])

  return (
    <SettingsSection title="Scorecard" description="Last 7 days, compared with the 7 days before. Lower is better for all three." level={3}>
      {!card && !failed && <Skeleton className="h-20 w-full" />}
      {failed && <p className="text-xs text-fg-3">The scorecard could not be loaded.</p>}
      {card && (
        <div data-testid={`workspace-scorecard-${slug}`} className="grid gap-2 sm:grid-cols-3">
          <Tile
            id="rollback-rate"
            label="Rollback rate"
            hint="Deploys that were rolled back."
            metric={card.rollback_rate}
            format={formatScorecardRate}
            unit={n => plural(n, 'deploy', 'deploys')}
          />
          <Tile
            id="request-to-done"
            label="Request-to-done time"
            hint="Median time from a card being filed to done."
            metric={card.request_to_done_ms}
            format={formatScorecardDuration}
            unit={n => plural(n, 'card done', 'cards done')}
          />
          <Tile
            id="step-in-rate"
            label="A person had to step in"
            hint="Finished cards where a person answered a decision, sent a correction or closed the card."
            metric={card.step_in_rate}
            format={formatScorecardRate}
            unit={n => plural(n, 'finished card', 'finished cards')}
          />
        </div>
      )}
    </SettingsSection>
  )
}
