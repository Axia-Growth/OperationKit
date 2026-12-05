import type { MouseEvent } from 'react'
import { cn } from './cn'
import { FOCUS_RING } from './Button'
import { StatusChip, type ChipTone } from './StatusChip'

/* ─────────────────────────────────────────────────────────
   LoopFeedItem (Figma 32:240, obj 902310) — one loop in a feed:
     title ................................ status chip
     Goal: <one line>          (Operator, comment 5: every loop row has it)
     meta: owner · cards · last step · when
   The goal is ONE line (truncated); the row is a link to the loop page.
   ───────────────────────────────────────────────────────── */
export function LoopFeedItem({
  title,
  goal,
  meta,
  tone,
  statusLabel,
  href,
  onOpen,
  className,
}: {
  title: string
  /** The loop's goal; shown as "Goal: …" on one line. Missing = "No goal written yet". */
  goal?: string | null
  /** Parts joined with " · ". */
  meta?: string | Array<string | null | undefined | false>
  tone: ChipTone
  statusLabel?: string
  href?: string
  onOpen?: (e: MouseEvent) => void
  className?: string
}) {
  const metaText = Array.isArray(meta) ? meta.filter(Boolean).join(' · ') : meta
  const goalText = goal?.trim()
  const body = (
    <>
      <span className="flex items-start gap-3">
        <span className="min-w-0 flex-1 truncate text-body-strong text-primary">{title}</span>
        <StatusChip tone={tone}>{statusLabel}</StatusChip>
      </span>
      <span data-testid="loop-goal" className={cn('block truncate text-body-sm', goalText ? 'text-secondary' : 'italic text-tertiary')}>
        {goalText ? `Goal: ${goalText}` : 'No goal written yet'}
      </span>
      {metaText && <span className="block truncate text-caption text-secondary">{metaText}</span>}
    </>
  )
  const cls = cn(
    'flex w-full flex-col gap-1 border-b border-line-default px-1 py-3 text-left transition-colors duration-fast last:border-b-0 hover:bg-hover sm:px-3',
    FOCUS_RING,
    className,
  )
  return href ? (
    <a data-testid="loop-feed-item" href={href} onClick={onOpen} className={cls}>
      {body}
    </a>
  ) : (
    <button data-testid="loop-feed-item" type="button" onClick={onOpen} className={cls}>
      {body}
    </button>
  )
}
