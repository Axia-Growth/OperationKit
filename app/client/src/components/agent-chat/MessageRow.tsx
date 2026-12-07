import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, MessageSquareReply, Pin } from 'lucide-react'
import { Skeleton, SkeletonText, cn } from '../ui'
import { AssistantBubble, BotThreadLink, CardChip, DraftCard, ErrorLine, FollowupLine, ToolLine, UserBubble, time } from './ChatItems'
import { LONG_PRESS_MS } from './chat-helpers'
import type { ChatAgentInfo, ChatCard, ChatDraft, ChatFollowup, ChatMessage, ChatThread, ReplyThreadSummary } from './types'

/** The message-list placeholder, on the shared Skeleton primitives. */
export function MessagesSkeleton() {
  return (
    <div className="space-y-4" aria-label="Loading conversation" data-testid="messages-skeleton">
      <div className="flex items-start gap-2.5"><Skeleton className="h-7 w-7 rounded-lg" /><SkeletonText lines={2} className="flex-1" /></div>
      <div className="flex justify-end"><Skeleton className="h-10 w-1/2 rounded-lg" /></div>
      <div className="flex items-start gap-2.5"><Skeleton className="h-7 w-7 rounded-lg" /><SkeletonText lines={3} className="flex-1" /></div>
    </div>
  )
}

/** The whole conversation pane (header, messages, composer) before the bot list has arrived. */
export function ConversationSkeleton() {
  return (
    <div className="flex h-full min-w-0 flex-col" aria-label="Loading conversation" data-testid="conversation-skeleton">
      <div className="flex items-center gap-2 border-b border-line bg-surface-1 px-2 py-2 sm:px-4">
        <Skeleton className="h-9 w-9 rounded-lg" />
        <div className="flex-1 space-y-1.5"><Skeleton className="h-4 w-40" /><Skeleton className="h-3 w-56" /></div>
      </div>
      <div className="flex-1 overflow-hidden px-3 py-4 sm:px-6">
        <div className="mx-auto max-w-[760px]"><MessagesSkeleton /></div>
      </div>
      <div className="border-t border-line bg-surface-1 px-3 pb-3 pt-3 sm:px-6">
        <Skeleton className="mx-auto h-11 max-w-[760px] rounded-lg" />
      </div>
    </div>
  )
}

/**
 * obj 901373: one message of the conversation plus its thread affordances — the
 * "Reply in thread" action (on hover or keyboard focus; always shown, and on
 * long-press, where there is no hover) and, once the message has replies, the
 * "N replies" link with the last reply's time.
 */
export function ThreadableMessage({
  m,
  summary,
  open,
  alwaysShowAction,
  onReply,
  children,
}: {
  m: ChatMessage
  summary?: ReplyThreadSummary
  /** This message's thread is the one open in the panel. */
  open: boolean
  alwaysShowAction: boolean
  onReply: () => void
  children: ReactNode
}) {
  const mine = m.role === 'user'
  const press = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current)
    press.current = null
  }
  useEffect(() => cancelPress, [])
  const n = summary?.reply_count ?? 0
  const last = summary?.last_reply_at ? time(summary.last_reply_at) : ''
  return (
    <div
      data-testid="threadable-message"
      data-message-id={m.id}
      className={cn('group/msg relative flex flex-col gap-1 rounded-lg', open && 'bg-accent/5 outline outline-1 outline-offset-4 outline-accent/40')}
      onTouchStart={() => { cancelPress(); press.current = setTimeout(onReply, LONG_PRESS_MS) }}
      onTouchEnd={cancelPress}
      onTouchMove={cancelPress}
      onTouchCancel={cancelPress}
    >
      {children}
      {(n > 0 || alwaysShowAction) && (
        <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-xs', mine ? 'justify-end' : 'ml-9')}>
          {n > 0 && (
            <button
              type="button"
              data-testid="thread-replies-link"
              onClick={onReply}
              aria-label={`${n} ${n === 1 ? 'reply' : 'replies'} in thread${last ? `, last reply ${last}` : ''}. Open thread`}
              className="inline-flex min-h-[28px] items-center gap-1.5 rounded-md px-1.5 font-medium text-accent-hover underline-offset-2 hover:bg-surface-2 hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
              <span>{n} {n === 1 ? 'reply' : 'replies'}</span>
              {last && <span className="font-normal text-fg-2">· last reply {last}</span>}
            </button>
          )}
          {alwaysShowAction && n === 0 && (
            <button
              type="button"
              onClick={onReply}
              className="inline-flex min-h-[28px] items-center gap-1.5 rounded-md px-1.5 text-fg-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
              Reply in thread
            </button>
          )}
        </div>
      )}
      {!alwaysShowAction && (
        <button
          type="button"
          onClick={onReply}
          title="Reply in thread"
          className={cn(
            'absolute -top-3 z-[1] inline-flex min-h-[28px] items-center gap-1.5 rounded-md border border-line bg-surface-1 px-2 text-xs text-fg-1 opacity-0 shadow-sm transition-opacity duration-fast',
            'hover:border-line-strong hover:text-fg-0 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 group-hover/msg:opacity-100',
            'right-2',
          )}
        >
          <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5" />
          Reply in thread
        </button>
      )}
    </div>
  )
}

export function MessageRow({
  m,
  agent,
  draft,
  card,
  followup,
  onCancelFollowup,
  onSend,
  onDiscard,
  onSave,
  onOpenBotThread,
  onContinue,
}: {
  m: ChatMessage
  agent: ChatAgentInfo
  draft?: ChatDraft
  card?: ChatCard
  followup?: ChatFollowup
  onCancelFollowup?: (f: ChatFollowup) => Promise<void>
  onSend: (d: ChatDraft) => Promise<void>
  onDiscard: (d: ChatDraft) => Promise<void>
  onSave: (d: ChatDraft, patch: Record<string, string>) => Promise<void>
  onOpenBotThread?: (id: number) => void
  onContinue?: () => void
}) {
  if (m.role === 'user') return <UserBubble m={m} />
  if (m.role === 'assistant') return <AssistantBubble m={m} agent={agent} onOpenBotThread={onOpenBotThread} onContinue={onContinue} />
  if (m.role === 'error') return <ErrorLine m={m} />
  const botThread = m.meta?.ok !== false ? m.meta?.bot_conversation_id : undefined
  // obj 901392: a scheduled follow-up renders as its own live line (when it fires, the note, Cancel).
  if (followup) return <FollowupLine followup={followup} onCancel={onCancelFollowup} />
  return (
    <>
      <ToolLine m={m} />
      {botThread && onOpenBotThread && <BotThreadLink id={botThread} onOpen={onOpenBotThread} className="ml-9 self-start" />}
      {draft && <DraftCard draft={draft} onSend={onSend} onDiscard={onDiscard} onSave={onSave} />}
      {card && <CardChip card={card} />}
    </>
  )
}

/**
 * obj 902441: two or more card-wake answers in a row show as ONE quiet row,
 * "<bot> handled N card wakes", that expands in place to the wakes themselves.
 */
export function FoldedCardWakes({
  messages,
  agent,
  render,
  onOpenThread,
}: {
  messages: ChatMessage[]
  agent: ChatAgentInfo
  render: (m: ChatMessage) => ReactNode
  onOpenThread?: () => void
}) {
  const [open, setOpen] = useState(false)
  const n = messages.length
  const failed = messages.filter(m => m.role === 'error').length
  return (
    <div className="flex flex-col gap-2" data-testid="folded-card-wakes" data-count={n}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-tertiary">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="inline-flex min-h-[28px] items-center gap-1 rounded-md px-1 text-secondary hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
        >
          {open ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />}
          <span>
            {agent.name} handled {n} card wake{n === 1 ? '' : 's'}
            {failed > 0 && <span className="text-danger"> · {failed} failed</span>}
          </span>
        </button>
        <span aria-hidden="true">·</span>
        <span>{time(messages[0].created_at)}{n > 1 ? ` – ${time(messages[n - 1].created_at)}` : ''}</span>
        {onOpenThread && (
          <button
            type="button"
            onClick={onOpenThread}
            className="rounded-md px-1 text-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
          >
            Open the Card wakes thread
          </button>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-3 border-l-2 border-line-soft pl-3" data-testid="folded-card-wakes-list">
          {messages.map(m => <div key={m.id} className="contents">{render(m)}</div>)}
        </div>
      )}
    </div>
  )
}

/**
 * obj 902441: side threads show inline under the message that was last in the
 * conversation when they were opened, as "N replies"; clicking opens the pane.
 */
export function SideThreadLinks({ threads, openId, onOpen }: { threads: ChatThread[]; openId: number | null; onOpen: (id: number) => void }) {
  return (
    <div className="flex flex-col gap-1" data-testid="side-thread-links">
      {threads.map(t => {
        const n = t.message_count
        return (
          <button
            key={t.id}
            type="button"
            data-testid="side-thread-link"
            data-thread={t.id}
            aria-current={openId === t.id ? 'true' : undefined}
            onClick={() => onOpen(t.id)}
            aria-label={`Side thread ${t.title}: ${n} ${n === 1 ? 'reply' : 'replies'}. Open it`}
            className={cn(
              'inline-flex min-h-[32px] max-w-full items-center gap-1.5 self-start rounded-md border border-line-soft px-2 text-caption text-secondary transition-colors duration-fast',
              'hover:border-line-default hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus',
              openId === t.id && 'border-line-strong bg-hover text-primary',
            )}
          >
            {t.pinned ? <Pin aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> : <MessageSquareReply aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
            <span className="min-w-0 truncate font-medium text-primary">{t.title}</span>
            <span className="shrink-0 font-medium text-accent-text">{n} {n === 1 ? 'reply' : 'replies'}</span>
            {t.last_active_at && <span className="hidden shrink-0 sm:inline">· last {time(t.last_active_at)}</span>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Older High Agency updates in this chat, folded into one row (obj 900947).
 * Nothing is deleted: "Show" expands them in place, and the Activity tab is
 * where new ones go.
 */
export function FoldedActivity({ messages, agent, onOpenActivity }: { messages: ChatMessage[]; agent: ChatAgentInfo; onOpenActivity: () => void }) {
  const [open, setOpen] = useState(false)
  const n = messages.length
  return (
    <div className="rounded-lg border border-dashed border-line bg-surface-1/60 px-3 py-2" data-testid="folded-activity">
      <div className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
        <span>{n} High Agency update{n === 1 ? '' : 's'} — now in Activity</span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(o => !o)}
          className="text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          {open ? 'Hide' : 'Show'}
        </button>
        <button
          type="button"
          onClick={onOpenActivity}
          className="text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          Open Activity
        </button>
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-3">
          {messages.map(m => <AssistantBubble key={m.id} m={m} agent={agent} />)}
        </div>
      )}
    </div>
  )
}
