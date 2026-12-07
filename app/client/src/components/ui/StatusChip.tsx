import type { ReactNode } from 'react'
import { cn } from './cn'

/* ─────────────────────────────────────────────────────────
   StatusChip (Figma 31:110, obj 902310) — the one status chip.
   A pill on the signal's tint with the signal's -text colour and a dot of
   the solid signal. Operator's rule: 'Needs you' is ORANGE (sig-needs) and
   'Ready for review' is VIOLET (sig-review) so they never get confused.
   'Working' rides the accent (it follows the brand, Blue or Clay).

     needs    Needs you         sig-needs   (orange)
     review   Ready for review  sig-review  (violet)
     working  Working           accent
     ok       Done              sig-ok
     warn     Waiting           sig-warn
     bad      Blocked           sig-bad
     neutral  Planning          bg-inset / text-secondary
   ───────────────────────────────────────────────────────── */
export type ChipTone = 'needs' | 'review' | 'working' | 'ok' | 'warn' | 'bad' | 'neutral'

const TONE: Record<ChipTone, { chip: string; dot: string }> = {
  needs: { chip: 'bg-sig-needs-tint text-sig-needs-text', dot: 'bg-sig-needs' },
  review: { chip: 'bg-sig-review-tint text-sig-review-text', dot: 'bg-sig-review' },
  working: { chip: 'bg-accent-tint text-accent-text', dot: 'bg-accent-solid' },
  ok: { chip: 'bg-sig-ok-tint text-sig-ok-text', dot: 'bg-sig-ok' },
  warn: { chip: 'bg-sig-warn-tint text-sig-warn-text', dot: 'bg-sig-warn' },
  bad: { chip: 'bg-sig-bad-tint text-sig-bad-text', dot: 'bg-sig-bad' },
  neutral: { chip: 'bg-inset text-secondary', dot: 'bg-[color:var(--text-tertiary)]' },
}

/** The default words for each tone, sentence case. */
export const CHIP_LABEL: Record<ChipTone, string> = {
  needs: 'Needs you',
  review: 'Ready for review',
  working: 'Working',
  ok: 'Done',
  warn: 'Waiting',
  bad: 'Blocked',
  neutral: 'Planning',
}

export function StatusChip({
  tone,
  children,
  dot = true,
  size = 'md',
  className,
}: {
  tone: ChipTone
  /** Defaults to the tone's own words (CHIP_LABEL). */
  children?: ReactNode
  dot?: boolean
  /** md = 20px (rows, cards), sm = 18px (dense meta lines). */
  size?: 'sm' | 'md'
  className?: string
}) {
  const t = TONE[tone]
  return (
    <span
      data-tone={tone}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill font-medium',
        size === 'sm' ? 'h-[18px] px-1.5 text-caption' : 'h-5 px-2 text-caption',
        t.chip,
        className,
      )}
    >
      {dot && <span aria-hidden="true" className={cn('h-1.5 w-1.5 shrink-0 rounded-pill', t.dot)} />}
      {children ?? CHIP_LABEL[tone]}
    </span>
  )
}
