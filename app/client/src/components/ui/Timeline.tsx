import type { ReactNode } from 'react'
import { cn } from './cn'
import { FOCUS_RING } from './Button'

/* ─────────────────────────────────────────────────────────
   Timeline rows (obj 902310): Event (Figma 32:311), Card (32:317) and
   Decision (32:325). A dot on a thin rail, the line of text, when, and for
   card / decision rows a small reference chip ("Card #902197", "Decision").
   Wrap rows in <Timeline>; the last row's rail ends at its dot.
   ───────────────────────────────────────────────────────── */
export type TimelineKind = 'event' | 'card' | 'decision'

const DOT: Record<TimelineKind, string> = {
  event: 'bg-[color:var(--text-tertiary)]',
  card: 'bg-accent-solid',
  decision: 'bg-sig-needs',
}

export function Timeline({ children, label = 'Timeline', className }: { children: ReactNode; label?: string; className?: string }) {
  return (
    <ol aria-label={label} className={cn('flex flex-col', className)}>
      {children}
    </ol>
  )
}

export function TimelineRow({
  kind = 'event',
  children,
  time,
  cardId,
  onOpenRef,
  refLabel,
  className,
}: {
  kind?: TimelineKind
  children: ReactNode
  /** "Today · 9:14 AM" */
  time?: string
  /** Card rows: the card number shown in the chip. */
  cardId?: number
  /** Click on the reference chip (open the card / the decision). */
  onOpenRef?: () => void
  /** Override the chip words. */
  refLabel?: string
  className?: string
}) {
  const ref = refLabel ?? (kind === 'card' && cardId ? `Card #${cardId}` : kind === 'decision' ? 'Decision' : null)
  const chipCls = cn(
    'inline-flex h-5 items-center rounded-sm px-1.5 text-caption font-medium',
    kind === 'decision' ? 'bg-sig-needs-tint text-sig-needs-text' : 'bg-inset text-secondary',
  )
  return (
    <li data-kind={kind} className={cn('group relative flex gap-3 pb-4 last:pb-0', className)}>
      <span aria-hidden="true" className="relative flex w-2 shrink-0 justify-center">
        <span className="absolute bottom-[-4px] top-3 w-px bg-[color:var(--line-default)] group-last:hidden" />
        <span className={cn('relative mt-[7px] h-2 w-2 rounded-pill', DOT[kind])} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-body-sm text-primary">{children}</span>
        <span className="flex flex-wrap items-center gap-2">
          {time && <span className="text-caption text-secondary">{time}</span>}
          {ref &&
            (onOpenRef ? (
              <button type="button" onClick={onOpenRef} className={cn(chipCls, 'hover:text-primary', FOCUS_RING)}>
                {ref}
              </button>
            ) : (
              <span className={chipCls}>{ref}</span>
            ))}
        </span>
      </div>
    </li>
  )
}
