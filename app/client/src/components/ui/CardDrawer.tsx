import { useId, type ReactNode } from 'react'
import { cn } from './cn'
import { CalmIcon } from './icons'
import { FOCUS_RING } from './Button'
import { StatusChip, type ChipTone } from './StatusChip'
import { SectionLabel } from './Decision'
import { Modal } from './Modal'

/* ─────────────────────────────────────────────────────────
   Card drawer (Figma 32:1453, obj 902310) — a card opened from the board,
   sliding in from the right:
     status chip · title · "Owner · #id · opened 2d ago"        [close]
     GOAL
     PART OF THIS LOOP — the loop, and one sentence (Operator, comment 6):
       "A loop is one goal a bot owns from start to finish. This card is
        one step of it."
     ACTIVITY — Timeline rows
     footer actions (Close · Send back · Mark done)
   CardDrawerPanel is the content; CardDrawer puts it in the shared Modal
   as a right-hand sheet (bottom sheet on a phone).
   ───────────────────────────────────────────────────────── */
export const LOOP_EXPLAINER = 'A goal is one thing, small or large, that a bot keeps moving until a person signs it off. This card is one step of it.'

export function CardDrawerPanel({
  title,
  tone,
  statusLabel,
  meta,
  pinned,
  goal,
  loop,
  activity,
  actions,
  onClose,
  titleId,
  className,
  children,
}: {
  title: string
  tone: ChipTone
  statusLabel?: string
  /** "Operation Kit · #902197 · opened 2d ago" */
  meta?: string
  /** obj 902452: shown first, above the goal (the card's pending decision, answerable). */
  pinned?: ReactNode
  goal?: ReactNode
  /** The loop this card is part of; omit when it is in none. */
  loop?: { title: string; href?: string; onOpen?: () => void }
  /** Usually a <Timeline> of TimelineRows. */
  activity?: ReactNode
  /** Footer buttons. */
  actions?: ReactNode
  onClose?: () => void
  titleId?: string
  className?: string
  /** Extra sections (summary, links …), rendered after the loop and before Activity. */
  children?: ReactNode
}) {
  const auto = useId()
  const tid = titleId ?? `cd${auto.replace(/:/g, '')}`
  return (
    <div data-testid="card-drawer" className={cn('flex h-full min-h-0 flex-col bg-raised', className)}>
      <header className="flex items-start gap-3 border-b border-line-default px-5 py-4">
        <div className="min-w-0 flex-1">
          <StatusChip tone={tone}>{statusLabel}</StatusChip>
          <h2 id={tid} className="mt-2 text-title text-primary">{title}</h2>
          {meta && <p className="mt-1 text-caption text-secondary">{meta}</p>}
        </div>
        {onClose && (
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-md text-secondary hover:bg-hover hover:text-primary', FOCUS_RING)}
          >
            <CalmIcon name="close" />
          </button>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-5 py-5">
        {pinned}
        {goal && (
          <section className="flex flex-col gap-1.5">
            <SectionLabel>Goal</SectionLabel>
            <div className="text-body text-primary">{goal}</div>
          </section>
        )}
        {loop && (
          <section className="flex flex-col gap-1.5" data-testid="part-of-this-loop">
            <SectionLabel>Part of this goal</SectionLabel>
            {loop.href ? (
              <a href={loop.href} onClick={loop.onOpen} className={cn('flex w-fit items-center gap-1.5 rounded-sm text-body-strong text-accent-text hover:underline', FOCUS_RING)}>
                <CalmIcon name="loops" size="sm" />
                {loop.title}
              </a>
            ) : (
              <span className="flex items-center gap-1.5 text-body-strong text-primary">
                <CalmIcon name="loops" size="sm" />
                {loop.title}
              </span>
            )}
            <p className="text-body-sm text-secondary">{LOOP_EXPLAINER}</p>
          </section>
        )}
        {children}
        {activity && (
          <section className="flex flex-col gap-3">
            <SectionLabel>Activity</SectionLabel>
            {activity}
          </section>
        )}
      </div>
      {actions && (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line-default px-5 py-3">{actions}</footer>
      )}
    </div>
  )
}

export function CardDrawer({
  open,
  onClose,
  ...panel
}: Omit<Parameters<typeof CardDrawerPanel>[0], 'onClose' | 'titleId'> & { open: boolean; onClose: () => void }) {
  const titleId = `drawer-${useId().replace(/:/g, '')}`
  return (
    <Modal open={open} onClose={onClose} variant="sheet" labelledBy={titleId} panelClassName="sm:w-[480px]">
      <CardDrawerPanel {...panel} titleId={titleId} onClose={onClose} />
    </Modal>
  )
}
