/**
 * Card and pull-request links on platform-written chat messages (obj 902872).
 *
 * A "Your job finished" message used to end with `Open the card: https://…`.
 * The chat renders markdown and markdown does not auto-link a bare URL, so that
 * line was plain text: nothing to tap, on desktop or on a phone.
 *
 * One format, written by the server and read by the client:
 *   - the server ends the message with markdown links (`cardLinkLine`,
 *     `pullRequestLinkLine`), which every markdown surface renders as a link;
 *   - the bot chat takes those lines off the text (`splitChatCardFooter`) and
 *     shows a real control instead: "Open card #N" (in-app, `/o/N`) and
 *     "Open pull request". It also takes off the OLD bare-URL lines, so a
 *     message stored before this change gets the control too.
 */
import type { ChatMessageMeta } from './types-agent-chat.js'
import { hasReviewTags, plainReviewText } from './chat-review-tags.js'

/** The in-app path of a card. Same-origin, so it opens inside the app (and the installed app). */
export function cardAppPath(id: number): string {
  return `/o/${id}`
}

export function cardLinkLabel(id: number): string {
  return `Open card #${id}`
}

export const PULL_REQUEST_LINK_LABEL = 'Open pull request'

/** A URL that may sit inside `[text](url)`: http(s) only, no characters that end or break the link. */
function linkable(url: string | null | undefined): string | null {
  const u = (url ?? '').trim()
  return /^https?:\/\/[^\s()<>"'`\\]+$/i.test(u) ? u : null
}

/** `[Open card #12](https://host/o/12)` — the footer line of a message about a card. */
export function cardLinkLine(id: number, url: string): string {
  const u = linkable(url)
  return u ? `[${cardLinkLabel(id)}](${u})` : `${cardLinkLabel(id)}: ${url}`
}

/** `[Open pull request](https://github.com/…/pull/7)`, or null when there is no usable URL. */
export function pullRequestLinkLine(url: string | null | undefined): string | null {
  const u = linkable(url)
  return u ? `[${PULL_REQUEST_LINK_LABEL}](${u})` : null
}

// Footer lines, new format and old. Each must be the WHOLE line.
const CARD_LINE = /^(?:\[Open card #\d{1,12}\]\((https?:\/\/[^\s()]+)\)|Open the card: (https?:\/\/\S+))$/
const PR_LINE = /^(?:\[Open pull request\]\((https?:\/\/[^\s()]+)\)|Pull request: (https?:\/\/\S+))$/

export interface ChatCardFooter {
  /** The message without its link lines. */
  text: string
  /** The pull request the footer named, if any. */
  prUrl: string | null
  /** A card link line was found (and removed). */
  hadCardLine: boolean
}

/**
 * Take the trailing card / pull-request link lines off a platform message.
 * Only lines at the very END are removed (blank lines between them too), so a
 * URL quoted inside the worker's summary is never touched.
 */
export function splitChatCardFooter(content: string): ChatCardFooter {
  const lines = (content ?? '').split('\n')
  let prUrl: string | null = null
  let hadCardLine = false
  while (lines.length) {
    const last = lines[lines.length - 1].trim()
    if (!last) { lines.pop(); continue }
    const card = hadCardLine ? null : CARD_LINE.exec(last)
    if (card) { hadCardLine = true; lines.pop(); continue }
    const pr = prUrl ? null : PR_LINE.exec(last)
    if (pr) { prUrl = linkable(pr[1] ?? pr[2]); lines.pop(); continue }
    break
  }
  if (!hadCardLine && !prUrl) return { text: content ?? '', prUrl: null, hadCardLine: false }
  return { text: lines.join('\n'), prUrl, hadCardLine }
}

/**
 * Platform-written chat lines that name ONE card and are shown as a plain bot
 * message. Each carries the card id in `meta.objective_id`.
 */
export const CARD_NOTICE_KINDS: ReadonlySet<string> = new Set(['standing_merge', 'card_wake_cap', 'decision_deploy'])

export interface ChatCardRef {
  cardId: number
  prUrl: string | null
  /** The text to show above the control. */
  text: string
}

/**
 * A job message stored before obj 905144 can hold the reviewer's raw answer
 * (`<verdict>`, `<mode>`, `<findings>` and the working notes before them).
 * Keep the platform's first line ("Your job finished — card #N …") and show the
 * rest as a plain verdict line and a findings list. New messages are already
 * stored clean, so this changes nothing for them.
 */
function jobTextWithoutReviewTags(text: string): string {
  if (!hasReviewTags(text)) return text
  const nl = text.indexOf('\n')
  const head = nl < 0 ? '' : text.slice(0, nl)
  const rest = nl < 0 ? text : text.slice(nl + 1)
  // The tags sit on the first line only when there is no platform head line.
  if (hasReviewTags(head)) return plainReviewText(text)
  return [head, '', plainReviewText(rest)].join('\n')
}

function cardId(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null
}

/**
 * The card a platform-written assistant message points at, or null when the
 * message is an ordinary bot answer (those are never rewritten).
 *
 *  - a job result (`meta.bot_job`, services/bots/bot-thread-delivery.ts): the
 *    link lines come off the text and become the control;
 *  - a card notice (CARD_NOTICE_KINDS): the text stays as written.
 */
export function chatCardRef(m: { role: string; content: string; meta: (ChatMessageMeta & { pr_url?: unknown }) | null }): ChatCardRef | null {
  if (m.role !== 'assistant' || !m.meta) return null
  const job = cardId(m.meta.bot_job)
  if (job) {
    const f = splitChatCardFooter(m.content)
    return { cardId: job, prUrl: f.prUrl, text: jobTextWithoutReviewTags(f.text) }
  }
  const id = cardId(m.meta.objective_id)
  if (id && typeof m.meta.kind === 'string' && CARD_NOTICE_KINDS.has(m.meta.kind)) {
    return { cardId: id, prUrl: linkable(typeof m.meta.pr_url === 'string' ? m.meta.pr_url : null), text: m.content }
  }
  return null
}
