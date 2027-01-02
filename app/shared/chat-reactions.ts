/**
 * Emoji reactions on a chat message (obj 905392). A small fixed set: anything
 * else is refused by the server. A reaction is only a reaction. It is stored in
 * its own table, never as a message, so it cannot wake a bot, answer a decision
 * or count as an approval.
 */
export const CHAT_REACTIONS = [
  { emoji: '👍', label: 'Thumbs up' },
  { emoji: '👎', label: 'Thumbs down' },
  { emoji: '❤️', label: 'Heart' },
  { emoji: '🎉', label: 'Celebrate' },
  { emoji: '👀', label: 'Looking' },
  { emoji: '✅', label: 'Done' },
] as const

export type ChatReactionEmoji = (typeof CHAT_REACTIONS)[number]['emoji']

export function isChatReaction(v: unknown): v is ChatReactionEmoji {
  return typeof v === 'string' && CHAT_REACTIONS.some(r => r.emoji === v)
}

/** One emoji on one message: how many people chose it, and whether the caller did. */
export interface ChatReactionSummary {
  emoji: ChatReactionEmoji
  count: number
  mine: boolean
}

/** `?message=<id>` on /chat/<slug>: open the chat scrolled to that message. */
export const MESSAGE_LINK_PARAM = 'message'

/** The address "Copy link" puts on the clipboard for one message. */
export function chatMessageLinkPath(slug: string, messageId: number): string {
  return `/chat/${encodeURIComponent(slug)}?${MESSAGE_LINK_PARAM}=${messageId}`
}

/** Where a linked message lives in the caller's own chat with the bot. */
export interface ChatMessageLocation {
  message_id: number
  /** null = the main conversation. */
  thread_id: number | null
  /** Set when the thread is a reply thread: the message it hangs under. */
  parent_message_id: number | null
}
