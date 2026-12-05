import type { ReactNode } from 'react'
import { cn } from './cn'
import { StatusChip, type ChipTone } from './StatusChip'

/* Badge — small chip for tags, counts, model/workspace/PR labels.
   `mono` renders machine data (PR #, ids) in JetBrains Mono. Tinted variants
   read straight from the status/accent tokens — never a hardcoded hex. */
type Tone = 'neutral' | 'accent' | 'verify' | 'amber' | 'alarm' | 'info'

const TONE: Record<Tone, string> = {
  // neutral / accent / info are outlines on the card surface, like StatusPill —
  // no lavender or greige fill (QA r2 #5, QA r3 #1)
  neutral: 'border-line-default bg-raised text-secondary',
  accent: 'border-[color:var(--accent-line)] bg-raised text-accent-text',
  verify: 'border-transparent bg-sig-ok-tint text-sig-ok-text',
  amber: 'border-transparent bg-sig-warn-tint text-sig-warn-text',
  alarm: 'border-transparent bg-sig-bad-tint text-sig-bad-text',
  info: 'border-[color:var(--accent-line)] bg-raised text-accent-text',
}

export function Badge({
  tone = 'neutral',
  mono,
  className,
  children,
}: {
  tone?: Tone
  mono?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-xs font-medium leading-none',
        mono && 'font-mono tracking-eyebrow',
        TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}

/* StatusPill — the 7-status pipeline chip, drawn as the Calm StatusChip
   (obj 902310). `human` (needs you) and the human `review` stage read ORANGE
   (sig-needs), AI review VIOLET (sig-review), live work the accent. This is
   the canonical status surface for tables/lists. */
export type PipelineStatus =
  | 'planning' | 'queue' | 'working' | 'ai' | 'review' | 'human' | 'done' | 'blocked'

const STATUS: Record<PipelineStatus, { label: string; tone: ChipTone }> = {
  planning: { label: 'Planning', tone: 'neutral' },
  queue:    { label: 'Queued', tone: 'neutral' },
  working:  { label: 'Working', tone: 'working' },
  ai:       { label: 'AI review', tone: 'review' },
  review:   { label: 'In review', tone: 'needs' },
  human:    { label: 'Needs you', tone: 'needs' },
  done:     { label: 'Done', tone: 'ok' },
  blocked:  { label: 'Blocked', tone: 'bad' },
}

export function StatusPill({ status, className }: { status: PipelineStatus; className?: string }) {
  const s = STATUS[status]
  return (
    <StatusChip tone={s.tone} className={className}>
      {s.label}
    </StatusChip>
  )
}
