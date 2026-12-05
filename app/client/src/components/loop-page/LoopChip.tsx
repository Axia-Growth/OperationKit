import { Link } from 'react-router-dom'
import { Repeat } from 'lucide-react'
import { cn } from '../ui'
import { loopRoute } from '../../lib/routes'
import { formatLoopId, type LoopDisplayStatus } from '../../../../shared/loops'
import { LOOP_STATUS_TONE } from './loopView'
import { useCardLoop } from './cardLoops'

/**
 * "Loop L-12: Knowledge base update" (obj 902223, design §7 / §9.5): a small
 * link to a loop's page. Used on decisions (Needs You stack, decision log) and,
 * through {@link CardLoopChip}, on the card page and board card. The dot carries
 * the loop's display status colour when it is known.
 */
export function LoopChip({
  id,
  title,
  status,
  prefix = 'Loop',
  className,
  testId = 'loop-chip',
}: {
  id: number
  title?: string | null
  status?: LoopDisplayStatus | null
  /** "Loop" on decisions, "Part of loop" on a card. */
  prefix?: string
  className?: string
  testId?: string
}) {
  const ref = formatLoopId(id)
  const tone = status ? LOOP_STATUS_TONE[status] : null
  return (
    <Link
      to={loopRoute(id)}
      onClick={e => e.stopPropagation()}
      data-testid={testId}
      data-loop-id={id}
      title={`${prefix} ${ref}${title ? `: ${title}` : ''}. Open the loop.`}
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-line bg-surface-2 px-1.5 py-px text-xs text-fg-1 transition-colors duration-fast hover:border-[color:var(--accent-line)] hover:text-accent',
        className,
      )}
    >
      {tone ? <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', tone.dot)} aria-hidden="true" /> : <Repeat className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />}
      <span className="shrink-0">{prefix} <span className="font-mono">{ref}</span>{title ? ':' : ''}</span>
      {title && <span className="min-w-0 truncate">{title}</span>}
    </Link>
  )
}

/** The "Part of loop" chip for one card; renders nothing when the card is in no loop (or loops are off). */
export function CardLoopChip({ cardId, className }: { cardId: number; className?: string }) {
  const loop = useCardLoop(cardId)
  if (!loop) return null
  return <LoopChip id={loop.id} title={loop.title} status={loop.display_status} prefix="Part of loop" className={className} testId="card-loop-chip" />
}
