import type { LoopDisplayStatus } from '../../../../shared/loops'
import { cn } from '../ui'
import { LOOP_STATUS_TONE } from './loopView'

/** A loop's status pill (design §9.1 colours). The label comes from the server (`status_label`). */
export function LoopStatusPill({ status, label, className }: { status: LoopDisplayStatus; label: string; className?: string }) {
  const tone = LOOP_STATUS_TONE[status]
  return (
    <span
      data-testid="loop-status-pill"
      data-status={status}
      className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium', tone.ring, tone.text, className)}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', tone.dot)} aria-hidden="true" />
      {label}
    </span>
  )
}
