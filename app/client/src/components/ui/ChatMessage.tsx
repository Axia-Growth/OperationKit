import type { ReactNode } from 'react'
import { cn } from './cn'
import { CalmIcon } from './icons'

/* ─────────────────────────────────────────────────────────
   Chat messages (Figma 32:93 User, 32:96 Bot, 32:104 System; obj 902310).
     user    the person's words, right-aligned on bg-inset
     bot     avatar + name + time, then the answer as plain text (no bubble)
     system  one quiet centred line ("Loop started · Pricing page refresh ·
             Fri 9:14 AM"). tone="needs" is the pointer to a decision —
             decisions never live in chat (Operator, comment 1): "One decision
             was sent to your Needs you tab …", with an Open link.
   ───────────────────────────────────────────────────────── */
export function ChatMessage({
  role,
  children,
  name,
  avatar,
  time,
  tone = 'neutral',
  action,
  attachments,
  className,
}: {
  role: 'user' | 'bot' | 'system'
  children: ReactNode
  /** Bot name (bot messages). */
  name?: string
  avatar?: ReactNode
  time?: string
  /** System line tone: `needs` = the orange decision pointer. */
  tone?: 'neutral' | 'needs'
  /** A link or button at the end of a system line ("Open it"). */
  action?: ReactNode
  /** File chips under a user message. */
  attachments?: ReactNode
  className?: string
}) {
  if (role === 'user') {
    return (
      <div data-role="user" className={cn('flex flex-col items-end gap-1', className)}>
        <div className="max-w-[min(560px,85%)] whitespace-pre-wrap break-words rounded-lg bg-inset px-3.5 py-2 text-body text-primary">
          {children}
        </div>
        {attachments}
        {time && <span className="px-1 text-caption text-tertiary">{time}</span>}
      </div>
    )
  }
  if (role === 'bot') {
    return (
      <div data-role="bot" className={cn('flex gap-3', className)}>
        <div className="shrink-0 pt-0.5">{avatar}</div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            {name && <span className="text-label text-primary">{name}</span>}
            {time && <span className="text-caption text-tertiary">{time}</span>}
          </div>
          <div className="mt-1 whitespace-pre-wrap break-words text-body text-primary">{children}</div>
        </div>
      </div>
    )
  }
  return (
    <div
      data-role="system"
      data-tone={tone}
      role={tone === 'needs' ? 'note' : undefined}
      className={cn(
        'flex items-center justify-center gap-2 text-center',
        tone === 'needs'
          ? 'mx-auto w-fit max-w-full rounded-md border border-sig-needs/30 bg-sig-needs-tint px-3 py-2 text-body-sm text-sig-needs-text'
          : 'text-caption text-secondary',
        className,
      )}
    >
      {tone === 'needs' && <CalmIcon name="needs-you" size="sm" className="shrink-0" />}
      <span className="min-w-0">{children}</span>
      {action}
    </div>
  )
}
