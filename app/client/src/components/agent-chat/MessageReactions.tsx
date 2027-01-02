import { memo, useState } from 'react'
import { Link2, SmilePlus } from 'lucide-react'
import { CHAT_REACTIONS, type ChatReactionEmoji, type ChatReactionSummary } from '@operationkit/shared'
import { cn } from '../ui'

/**
 * obj 905392: the two actions on one message. Reactions: a chip per emoji with
 * its count (press to add or take back your own) and a small picker with the
 * fixed set. Copy link: the address that opens the chat on this message. The
 * emoji themselves come from the shared set, never from this file.
 */
const NONE: ChatReactionSummary[] = []

/**
 * Memoised, with handlers that take the message id, so a long list does not
 * redraw every row's actions each time a page of older messages is added.
 */
export const MessageReactions = memo(function MessageReactions({
  messageId,
  reactions: given,
  mine,
  alwaysShowActions,
  onReact,
  onCopyLink,
}: {
  messageId: number
  reactions?: ChatReactionSummary[]
  /** The message is the person's own (right-aligned). */
  mine: boolean
  alwaysShowActions: boolean
  onReact: (messageId: number, emoji: ChatReactionEmoji, on: boolean) => void
  onCopyLink: (messageId: number) => void
}) {
  const reactions = given ?? NONE
  const [picking, setPicking] = useState(false)
  const label = (emoji: string) => CHAT_REACTIONS.find(r => r.emoji === emoji)?.label ?? 'Reaction'
  const quiet = !alwaysShowActions && !picking && 'opacity-0 focus-visible:opacity-100 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100'
  const action = 'inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded-md text-fg-2 transition-opacity duration-fast hover:bg-surface-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]'
  return (
    <div className={cn('flex flex-wrap items-center gap-1 text-xs', mine ? 'justify-end' : 'ml-9')} data-testid="message-reactions" data-message-id={messageId}>
      {reactions.map(r => (
        <button
          key={r.emoji}
          type="button"
          data-testid="reaction-chip"
          data-emoji={r.emoji}
          data-count={r.count}
          aria-pressed={r.mine}
          aria-label={`${label(r.emoji)}, ${r.count}. ${r.mine ? 'Remove your reaction' : 'Add your reaction'}`}
          onClick={() => onReact(messageId, r.emoji, !r.mine)}
          className={cn(
            'inline-flex min-h-[28px] items-center gap-1 rounded-full border px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 [@media(pointer:coarse)]:min-h-[44px]',
            r.mine ? 'border-accent/50 bg-accent/10 text-fg-0' : 'border-line bg-surface-1 text-fg-1 hover:border-line-strong',
          )}
        >
          <span aria-hidden="true">{r.emoji}</span>
          <span className="tabular-nums">{r.count}</span>
        </button>
      ))}
      <button
        type="button"
        data-testid="reaction-add"
        aria-label="Add reaction"
        aria-expanded={picking}
        title="Add reaction"
        onClick={() => setPicking(p => !p)}
        className={cn(action, quiet)}
      >
        <SmilePlus aria-hidden="true" className="h-4 w-4" />
      </button>
      <button type="button" data-testid="message-copy-link" aria-label="Copy link to message" title="Copy link" onClick={() => onCopyLink(messageId)} className={cn(action, quiet)}>
        <Link2 aria-hidden="true" className="h-4 w-4" />
      </button>
      {picking && (
        <div role="group" aria-label="Choose a reaction" data-testid="reaction-picker" className="inline-flex items-center gap-0.5 rounded-full border border-line bg-surface-1 px-1 shadow-sm">
          {CHAT_REACTIONS.map(r => {
            const have = reactions.find(x => x.emoji === r.emoji)?.mine ?? false
            return (
              <button
                key={r.emoji}
                type="button"
                data-testid="reaction-option"
                data-emoji={r.emoji}
                aria-label={r.label}
                aria-pressed={have}
                title={r.label}
                onClick={() => {
                  setPicking(false)
                  onReact(messageId, r.emoji, !have)
                }}
                className={cn('inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded-full hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:min-w-[44px]', have && 'bg-accent/10')}
              >
                <span aria-hidden="true">{r.emoji}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
