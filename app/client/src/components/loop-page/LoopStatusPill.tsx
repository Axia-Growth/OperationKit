import type { LoopDisplayStatus } from '../../../../shared/loops'
import { StatusChip } from '../ui'
import { LOOP_CHIP } from './loopView'

/**
 * A loop's status chip (Calm, Figma 31:110): needs you orange, ready for review
 * violet, working on the accent. The status comes from the server
 * (`display_status`); the chip uses its own short words, and the server's longer
 * `status_label` is the hover text.
 */
export function LoopStatusPill({ status, label, className }: { status: LoopDisplayStatus; label?: string; className?: string }) {
  const chip = LOOP_CHIP[status]
  return (
    <span data-testid="loop-status-pill" data-status={status} title={label && label !== chip.label ? label : undefined} className="inline-flex shrink-0 align-middle">
      <StatusChip tone={chip.tone} className={className}>{chip.label}</StatusChip>
    </span>
  )
}
