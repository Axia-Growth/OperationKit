import { Link } from 'react-router-dom'
import { displayCardTitle, type CardTitleDisplay } from '@operationkit/shared'
import { Badge, cn } from './ui'
import { loopRoute } from '../lib/routes'
import { formatLoopId } from '../../../shared/loops'
import { useCardLoop } from './loop-page/cardLoops'

/**
 * Card titles in plain words (obj 904933). Bots write machine prefixes in front
 * of a title ("READ-ONLY (L-12):", "L-13:", "PLAN:"). The board, the lists and
 * the card page show the title without them; what a prefix meant becomes a
 * small tag. Display only: the stored title is unchanged and stays on hover
 * (and in the card's Details).
 */

/** Hover text that keeps the stored title reachable; undefined when nothing was stripped. */
export function storedTitleHint(d: CardTitleDisplay): string | undefined {
  return d.stripped ? `Stored title: ${d.raw}` : undefined
}

/** The title's words, for a list row. The stored title is on hover when it differs. */
export function CardTitleText({ title, fallback = '' }: { title: string | null | undefined; fallback?: string }) {
  const d = displayCardTitle(title)
  if (!d.stripped) return <>{d.text || fallback}</>
  return <span title={storedTitleHint(d)} data-stored-title={d.raw}>{d.text}</span>
}

/**
 * The meaning of the stripped prefixes: a "Read-only" / "Plan" / "PR only" tag,
 * and a link to the goal the title named. The goal link is left out when the
 * card's own goal chip already shows that goal. Renders nothing for a normal title.
 */
export function CardTitleTags({ title, cardId, className }: { title: string | null | undefined; cardId: number; className?: string }) {
  const d = displayCardTitle(title)
  const loop = useCardLoop(cardId)
  const showGoal = d.loopId !== null && loop?.id !== d.loopId
  if (d.tags.length === 0 && !showGoal) return null
  return (
    <span data-testid="card-title-tags" className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      {d.tags.map(t => (
        <span key={t.key} title={t.hint} data-title-tag={t.key} className="inline-flex shrink-0">
          <Badge tone="neutral">{t.label}</Badge>
        </span>
      ))}
      {showGoal && d.loopId !== null && (
        <Link
          to={loopRoute(d.loopId)}
          onClick={e => e.stopPropagation()}
          data-testid="card-title-goal"
          title={`Goal ${formatLoopId(d.loopId)}. Open the goal.`}
          className="shrink-0 text-accent-text hover:underline"
        >
          Goal <span className="font-mono">{formatLoopId(d.loopId)}</span>
        </Link>
      )}
    </span>
  )
}
