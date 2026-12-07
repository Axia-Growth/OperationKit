import type { ReactNode } from 'react'
import { cn } from './cn'
import { FOCUS_RING } from './Button'
import { StatusChip, type ChipTone } from './StatusChip'

/* ─────────────────────────────────────────────────────────
   BoardCard (Figma 32:167, obj 902310) — one card in a board column:
   title, status chip, the card number (#902197, mono) and the bot that
   owns it. States: default (raised + line-default), hover (line-strong),
   selected (the open card: accent border + accent tint ring), focus
   (accent-focus ring), and `muted` for a done card.
   ───────────────────────────────────────────────────────── */
export function BoardCard({
  id,
  title,
  tone,
  statusLabel,
  owner,
  ownerAvatar,
  selected,
  muted,
  onOpen,
  extra,
  className,
}: {
  id: number
  title: string
  tone: ChipTone
  /** Chip words; default = the tone's own (Working, Needs you …). */
  statusLabel?: string
  owner?: string
  ownerAvatar?: ReactNode
  selected?: boolean
  muted?: boolean
  onOpen?: () => void
  /** Anything extra under the meta row (a PR chip, a loop chip). */
  extra?: ReactNode
  className?: string
}) {
  return (
    <button
      type="button"
      data-testid="board-card"
      aria-pressed={selected || undefined}
      onClick={onOpen}
      className={cn(
        'flex w-full flex-col gap-2 rounded-lg border bg-raised p-3 text-left transition-colors duration-fast ease-out',
        selected ? 'border-accent-solid ring-1 ring-accent-solid' : 'border-line-default hover:border-line-strong',
        FOCUS_RING,
        className,
      )}
    >
      <span className={cn('line-clamp-2 text-body-strong', muted ? 'text-secondary' : 'text-primary')}>{title}</span>
      <span className="flex flex-wrap items-center gap-2">
        <StatusChip tone={tone}>{statusLabel}</StatusChip>
        <span className="font-mono text-mono text-secondary">#{id}</span>
      </span>
      {(owner || ownerAvatar) && (
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-secondary">
          {ownerAvatar}
          {owner && <span className="truncate">{owner}</span>}
        </span>
      )}
      {extra}
    </button>
  )
}
