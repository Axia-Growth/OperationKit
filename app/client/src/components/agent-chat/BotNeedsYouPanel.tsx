import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { NEEDS_YOU_LABELS, WORK_GROUPS, type BotWorkCard, type BotWorkView } from '@operationkit/shared'
import { api } from '../../lib/api'
import { Button, Skeleton } from '../ui'
import { InlineDecisionList } from '../decisions/InlineDecision'

/* The bot header's "N needs you" chip opens this (obj 902452): what this bot
   needs from the person, answerable right here. Each decision shows its
   question and answer buttons; a card that waits on something else (blocked, a
   secret, its spend ceiling) is one row naming that reason. "All runs" still
   leads to the Runs tab. Reads the same view as the Runs tab
   (GET /api/agent-chat/agents/:slug/work), so the two never disagree. */

export function needsYouCards(view: BotWorkView | null): BotWorkCard[] {
  if (!view) return []
  return WORK_GROUPS.flatMap(g => view.groups[g] ?? []).filter(c => c.needs_you.length > 0)
}

export function BotNeedsYouPanel({ slug, botName, onOpenRuns, onChanged }: {
  slug: string
  botName: string
  /** The Runs tab. */
  onOpenRuns?: () => void
  /** Something was answered (refresh the counts). */
  onChanged?: () => void
}) {
  const [view, setView] = useState<BotWorkView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      setView(await api.get<BotWorkView>(`/agent-chat/agents/${encodeURIComponent(slug)}/work`))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load what needs you')
    }
  }, [slug])
  useEffect(() => { void load() }, [load])

  const cards = useMemo(() => needsYouCards(view), [view])
  const byCard = useMemo(() => {
    const m = new Map<number, BotWorkCard>()
    for (const c of cards) for (const id of c.decision_ids ?? []) m.set(id, c)
    return m
  }, [cards])
  const ids = useMemo(() => [...byCard.keys()], [byCard])
  const other = cards.filter(c => c.needs_you.some(r => r !== 'decision'))

  return (
    <section
      aria-label={`What ${botName} needs from you`}
      data-testid="bot-needs-you-panel"
      className="border-b border-line-default bg-raised"
    >
      <div className="mx-auto flex max-w-[860px] flex-col gap-2 px-3 py-3 sm:px-6">
        <div className="flex items-center gap-2">
          <h2 className="text-label text-primary">Needs you</h2>
          {onOpenRuns && (
            <Button size="xs" variant="ghost" className="ml-auto" onClick={onOpenRuns}>All runs</Button>
          )}
        </div>
        {error && !view && <p role="alert" className="text-body-sm text-sig-bad-text">{error}</p>}
        {!view && !error && <Skeleton className="h-16 w-full" />}
        {view && ids.length === 0 && other.length === 0 && (
          <p className="text-body-sm text-secondary" data-testid="bot-needs-you-empty">Nothing needs you right now.</p>
        )}
        {ids.length > 0 && (
          <InlineDecisionList
            ids={ids}
            from={() => botName}
            label={d => {
              const c = d.objective_id != null ? byCard.get(d.id) : undefined
              return c ? <Link to={`/o/${c.id}`} className="hover:text-accent-text"><span className="tabular-nums text-tertiary">#{c.id}</span> {c.title}</Link> : undefined
            }}
            onAnswered={() => { onChanged?.(); void load() }}
            className="rounded-lg border border-line-default bg-canvas"
          />
        )}
        {other.length > 0 && (
          <ul className="divide-y divide-line-default rounded-lg border border-line-default bg-canvas">
            {other.map(c => (
              <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-body-sm" data-testid="bot-needs-you-card" data-card={c.id}>
                <Link to={`/o/${c.id}`} className="min-w-0 flex-1 truncate text-primary hover:text-accent-text"><span className="tabular-nums text-tertiary">#{c.id}</span> {c.title}</Link>
                <span className="text-caption text-secondary">{c.needs_you.filter(r => r !== 'decision').map(r => NEEDS_YOU_LABELS[r]).join(', ')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
