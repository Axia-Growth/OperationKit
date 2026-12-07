import { useState, type MouseEvent } from 'react'
import { ago } from '../agent-chat/BotLiveStatus'
import { cn } from '../ui/cn'

/* When a decision was asked (obj 902545): the short relative time Ready to
   close already uses ("3h ago"), with the exact local date and time in the
   viewer's time zone on hover (title) and on a tap / long-press on a touch
   screen, where there is no hover. Read from the decision's own created_at,
   never the card's updated_at. */

/** Parse an ISO or SQLite `YYYY-MM-DD HH:MM:SS` (UTC) timestamp; null when unreadable. */
export function parseAskedAt(iso: string | null | undefined): Date | null {
  if (!iso) return null
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "Dec 7, 2026, 4:11 AM" in the viewer's own time zone. */
export function exactAskedAt(iso: string | null | undefined): string {
  const d = parseAskedAt(iso)
  return d ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''
}

export function AskedAt({
  iso,
  prefix = '',
  className,
  now,
}: {
  /** The decision's created_at. */
  iso: string | null | undefined
  /** Text before the relative time, e.g. "asked ". */
  prefix?: string
  className?: string
  /** For tests: the "now" the relative time is measured from. */
  now?: number
}) {
  const [exactShown, setExactShown] = useState(false)
  const exact = exactAskedAt(iso)
  if (!exact) return null
  const rel = ago(iso as string, now)
  const toggle = (e: MouseEvent) => {
    // The row behind it may be clickable; a tap here only shows the exact time.
    e.stopPropagation()
    setExactShown(v => !v)
  }
  return (
    <time
      data-testid="decision-asked-at"
      dateTime={parseAskedAt(iso)!.toISOString()}
      title={`Asked ${exact}`}
      aria-label={`Asked ${exact}`}
      tabIndex={0}
      role="button"
      aria-pressed={exactShown}
      onClick={toggle}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          setExactShown(v => !v)
        }
      }}
      onContextMenu={e => {
        // Long-press on a touch screen opens the context menu: show the exact time instead.
        e.preventDefault()
        setExactShown(true)
      }}
      className={cn('shrink-0 cursor-default whitespace-nowrap tabular-nums', className)}
    >
      {prefix}{exactShown ? exact : rel}
    </time>
  )
}
