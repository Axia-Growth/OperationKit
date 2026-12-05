import type { ReactNode } from 'react'
import { cn } from './cn'

/* EmptyState (Figma 32:1526, obj 902310) — the calm "nothing here yet"
   surface for empty tables/lists/pages. Centered icon tile (bg-inset,
   text-secondary) + heading + one line of guidance + optional action. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  compact,
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
  className?: string
  compact?: boolean
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center',
        compact ? 'gap-2 py-8' : 'gap-3 py-14',
        className,
      )}
    >
      {icon && (
        <div className="grid h-11 w-11 place-items-center rounded-lg bg-inset text-secondary">
          {icon}
        </div>
      )}
      <div className="space-y-1">
        <p className="text-heading text-primary">{title}</p>
        {description && <p className="mx-auto max-w-[44ch] text-body-sm text-secondary">{description}</p>}
      </div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}
