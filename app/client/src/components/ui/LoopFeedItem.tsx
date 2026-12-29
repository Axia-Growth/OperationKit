import type { MouseEvent } from 'react'
import { loopHasPlainSummary, loopPlainSummary } from '../../../../shared/loops'
import { cn } from './cn'
import { FOCUS_RING } from './Button'
import { StatusChip, type ChipTone } from './StatusChip'

/* ─────────────────────────────────────────────────────────
   LoopFeedItem (Figma 32:240, obj 902310) — one loop in a feed:
     title ................................ status chip
     <plain summary, one line>   (only when one was written)
     meta: owner · cards · last step · when
   obj 904932 (Operator's design review, 2026-12-22): the row leads with words a
   business owner can read. The goal text is written for the bots to check
   ("PR on … with CI green"), so it is NOT on the row any more: it sits under
   Details on the goal page. A goal with no plain summary shows its title alone.
   ───────────────────────────────────────────────────────── */
export function LoopFeedItem({
  title,
  summary,
  meta,
  tone,
  statusLabel,
  href,
  onOpen,
  className,
}: {
  title: string
  /** The stored plain-language summary (`plain_summary`). Empty, or the same as the title = the title leads alone. */
  summary?: string | null
  /** Parts joined with " · ". */
  meta?: string | Array<string | null | undefined | false>
  tone: ChipTone
  statusLabel?: string
  href?: string
  onOpen?: (e: MouseEvent) => void
  className?: string
}) {
  const metaText = Array.isArray(meta) ? meta.filter(Boolean).join(' · ') : meta
  const summaryText = loopHasPlainSummary({ title, plain_summary: summary }) ? loopPlainSummary({ title, plain_summary: summary }) : null
  const body = (
    <>
      <span className="flex items-start gap-3">
        <span className="min-w-0 flex-1 truncate text-body-strong text-primary">{title}</span>
        <StatusChip tone={tone}>{statusLabel}</StatusChip>
      </span>
      {summaryText && <span data-testid="loop-summary" className="block truncate text-body-sm text-secondary">{summaryText}</span>}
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
