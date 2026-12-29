import { useState } from 'react'
import { NEEDS_YOU_PARTS, NEEDS_YOU_PART_LABELS, type NeedsYouParts } from '@operationkit/shared'
import { cn } from '../ui/cn'
import { NeedsYouPartListModal } from './NeedsYouPartListModal'

/**
 * obj 904952 — the plain-words total + three parts, the SAME on every screen
 * (sidebar, Board, Goals, Notifications): "N need you: X decisions, Y cards
 * to sign off, Z goals to close". Each part is a button opening the exact
 * list behind its number (acceptance c3); nothing here computes a count —
 * it only renders one already read by `useNeedsYouTotal`.
 */
export function NeedsYouPartsStrip({
  total,
  parts,
  workspace,
  className,
  testIdPrefix = 'needs-you-parts',
}: {
  total: number
  parts: NeedsYouParts
  workspace?: string | null
  className?: string
  testIdPrefix?: string
}) {
  const [openPart, setOpenPart] = useState<(typeof NEEDS_YOU_PARTS)[number] | null>(null)
  if (total === 0) {
    return <span data-testid={`${testIdPrefix}-empty`} className={className}>Nothing needs you</span>
  }
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-x-1', className)}>
      <span data-testid={`${testIdPrefix}-total`} className="font-mono font-semibold">{total}</span>
      <span>need you:</span>
      {NEEDS_YOU_PARTS.map((part, i) => (
        <span key={part} className="inline-flex items-center gap-1">
          {i > 0 && <span aria-hidden="true">,</span>}
          <button
            type="button"
            data-testid={`${testIdPrefix}-part-${part}`}
            onClick={() => setOpenPart(part)}
            className="underline-offset-2 hover:underline focus-visible:outline-none focus-visible:underline"
          >
            {parts[part]} {NEEDS_YOU_PART_LABELS[part].toLowerCase()}
          </button>
        </span>
      ))}
      {openPart && (
        <NeedsYouPartListModal part={openPart} workspace={workspace} onClose={() => setOpenPart(null)} />
      )}
    </span>
  )
}
