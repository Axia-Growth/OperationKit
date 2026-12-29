// The main conversation's timeline (obj 900947, obj 902441). Messages are
// never rewritten or deleted here; runs of them are only FOLDED into one quiet
// row that expands in place. Pure, so the folding rules are tested without
// rendering.
//
//  - High Agency updates (obj 900947): the server flags old ones with
//    `meta.activity_feed` when the chat is read; each run of them folds into
//    "3 High Agency updates — now in Activity".
//  - Card wakes (obj 902441): a card wake's answer is also posted in the main
//    chat (`meta.kind = 'card_wake_reply'`, or `card_wake_failed` for a wake
//    that failed for good). Two or more in a row fold into "<bot> handled N
//    card wakes". The wakes themselves stay in the bot's Card wakes thread.
//  - Reply threads (obj 902646): a "Reply in thread" thread that holds a reply
//    gets ONE row in the conversation, placed where its NEWEST reply falls in
//    time, so a new reply shows at the bottom of the chat however far up the
//    parent message is. The row points at the thread; the thread's messages are
//    never part of this list.
//  - Account-switch notices (obj 904930): "Seat 4 reached its usage limit, so
//    this reply moved to Seat 8" is not something the person has to act on. The
//    server no longer writes it to the conversation (it goes to the seat audit
//    log); rows already stored are left out here. Every OTHER error row (no
//    account left, the reply could not be made) is still shown.
//  - Tool actions (obj 904930): the step-by-step lines of one bot turn (Created
//    card, Posted an update, Read card …) fold into ONE expandable "N actions"
//    row. A failed action stays visible while folded, and a row the person acts
//    on (a draft, a decision, a breakdown, a secret form, a branding preview,
//    an image, a started loop) is never folded.
//  - Side threads (obj 902441): no longer tabs. Each one is shown inline in the
//    conversation, under the last message that was there when it was opened.
import { loopStartedOf } from './ChatPointers'
import type { ChatMessage, ChatThread, ReplyThreadActivity } from './types'

export type ChatItem =
  | { kind: 'message'; m: ChatMessage }
  | { kind: 'feed'; key: string; messages: ChatMessage[] }
  | { kind: 'wakes'; key: string; messages: ChatMessage[] }
  | { kind: 'actions'; key: string; messages: ChatMessage[] }
  | { kind: 'threads'; key: string; threads: ChatThread[] }
  | { kind: 'thread-activity'; key: string; activity: ReplyThreadActivity }

export function isFeedMessage(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return m.role === 'assistant' && m.meta?.activity_feed === true
}

/** The kinds of main-chat rows a card wake writes (card-wakes.ts). */
export const CARD_WAKE_KINDS: ReadonlySet<string> = new Set(['card_wake_reply', 'card_wake_failed'])

export function isCardWakeMessage(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return (m.role === 'assistant' || m.role === 'error') && CARD_WAKE_KINDS.has(m.meta?.kind ?? '')
}

/** This many card-wake rows in a row fold into one; a lone one shows as it is. */
export const MIN_FOLDED_WAKES = 2

/** Notices that are kept for admins (seat audit log, server log) and never drawn in a conversation. */
export const HIDDEN_NOTICE_KINDS: ReadonlySet<string> = new Set(['seat_moved'])

/**
 * obj 904930: an account-switch notice. Only an `error`-role row with one of
 * the {@link HIDDEN_NOTICE_KINDS} is hidden; a real failure (any other error
 * row, with or without a kind) is not.
 */
export function isHiddenNotice(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return m.role === 'error' && HIDDEN_NOTICE_KINDS.has(m.meta?.kind ?? '')
}

/** A tool action that did not work. It is folded with its turn but stays visible while folded. */
export function isFailedAction(m: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  return m.role === 'tool' && m.meta?.ok === false
}

/**
 * obj 904930: a tool row that is only a line of text ("Created card #12",
 * "Posted an update"), so it can sit behind the turn's "N actions" row.
 *
 * NOT foldable, because the person reads or acts on them: a draft to send, a
 * raised decision, a proposed or revised breakdown, a branding preview, a
 * secret form (and its saved / closed lines), an attached image, a started
 * loop, and the server's own trigger lines (a `kind`, e.g. a card wake or a
 * follow-up that fired), which say why the bot spoke.
 */
export function isFoldableAction(m: ChatMessage): boolean {
  if (m.role !== 'tool') return false
  if (isFailedAction(m)) return true
  const meta = m.meta
  if (meta?.kind) return false
  if (meta?.draft_id !== undefined || meta?.decision_id !== undefined) return false
  if (meta?.outcome_proposal_id !== undefined || meta?.outcome_proposal_revised_id !== undefined) return false
  if (meta?.branding_proposal_id !== undefined || meta?.secret_request_id !== undefined) return false
  if ((m.images ?? []).length > 0) return false
  if (loopStartedOf(m)) return false
  return true
}

/** A saved file's action line, as the person reads it: a plain label, with the path kept for the details. */
export interface SavedDocLabel { label: string; path: string }

/** File names that say what was saved without the folder they sit in. */
const SAVED_DOC_NAMES: Record<string, string> = {
  journal: 'journal',
  profile: 'profile',
  'automation-ideas': 'automation ideas',
  'decision-log': 'decision log',
}

/**
 * obj 904930: "Saved workspaces/acme/bots/helper/journal.md" is an internal
 * path, not something to read in a conversation. A write_doc line shows as
 * "Saved journal" / "Saved a note" and keeps the full path for its details.
 * Null for every other line (and for a save that failed: its text is the
 * reason, which the person needs).
 */
export function savedDocLabel(m: Pick<ChatMessage, 'role' | 'tool_name' | 'content' | 'meta'>): SavedDocLabel | null {
  if (m.role !== 'tool' || m.tool_name !== 'write_doc' || m.meta?.ok === false) return null
  const hit = /^Saved (\S+\.[A-Za-z0-9]+)( \(\d+ value\(s\) redacted\))?$/.exec(m.content.trim())
  if (!hit) return null
  const path = hit[1]
  const name = (path.split('/').pop() ?? '').replace(/\.[A-Za-z0-9]+$/, '').toLowerCase()
  const what = SAVED_DOC_NAMES[name] ?? (path.includes('/decisions/') ? 'a decision note' : 'a note')
  return { label: `Saved ${what}${hit[2] ?? ''}`, path }
}

/** This many tool actions in one turn fold into one row; a lone one shows as it is. */
export const MIN_FOLDED_ACTIONS = 2

/** `working` = a reply is being made right now in this lane: its actions so far are left unfolded. */
export interface FoldOptions { working?: boolean }

/**
 * obj 904930: fold the tool actions of each bot turn into one `actions` item.
 * A turn runs from one user or assistant message to the next, so every action
 * the bot took before it answered is ONE row, placed where the first action
 * was. Rows that are not foldable keep their own place in the turn.
 */
export function foldToolActions(items: ChatItem[], opts: FoldOptions = {}): ChatItem[] {
  const out: ChatItem[] = []
  let turn: ChatItem[] = []
  const flush = (live = false) => {
    const actions = turn.flatMap(it => (it.kind === 'message' && isFoldableAction(it.m) ? [it.m] : []))
    if (live || actions.length < MIN_FOLDED_ACTIONS) {
      out.push(...turn)
    } else {
      let placed = false
      for (const it of turn) {
        if (it.kind === 'message' && isFoldableAction(it.m)) {
          if (!placed) out.push({ kind: 'actions', key: `actions-${actions[0].id}`, messages: actions })
          placed = true
        } else {
          out.push(it)
        }
      }
    }
    turn = []
  }
  for (const item of items) {
    const endsTurn = item.kind !== 'message' || item.m.role === 'user' || item.m.role === 'assistant'
    if (endsTurn) {
      flush()
      out.push(item)
    } else {
      turn.push(item)
    }
  }
  // The reply still being made: its actions show one by one as they happen,
  // and fold once the answer (or the next message) is there.
  flush(opts.working === true)
  return out
}

/** A reply thread's (or side thread's) rows: notices left out, each turn's actions folded. */
export function foldThreadMessages(messages: ChatMessage[], opts: FoldOptions = {}): ChatItem[] {
  return foldToolActions(messages.filter(m => !isHiddenNotice(m)).map(m => ({ kind: 'message', m })), opts)
}

/** Fold consecutive flagged messages into one collapsed item; everything else passes through. */
export function foldFeedMessages(messages: ChatMessage[]): ChatItem[] {
  const out: ChatItem[] = []
  for (const m of messages) {
    if (isFeedMessage(m)) {
      const last = out[out.length - 1]
      if (last?.kind === 'feed') last.messages.push(m)
      else out.push({ kind: 'feed', key: `feed-${m.id}`, messages: [m] })
    } else {
      out.push({ kind: 'message', m })
    }
  }
  return out
}

/** Fold each run of {@link MIN_FOLDED_WAKES}+ card-wake rows into one `wakes` item. */
export function foldCardWakes(items: ChatItem[]): ChatItem[] {
  const out: ChatItem[] = []
  let run: ChatMessage[] = []
  const flush = () => {
    if (run.length >= MIN_FOLDED_WAKES) out.push({ kind: 'wakes', key: `wakes-${run[0].id}`, messages: run })
    else for (const m of run) out.push({ kind: 'message', m })
    run = []
  }
  for (const item of items) {
    if (item.kind === 'message' && isCardWakeMessage(item.m)) {
      run.push(item.m)
      continue
    }
    flush()
    out.push(item)
  }
  flush()
  return out
}

/** A server timestamp (SQLite 'YYYY-MM-DD HH:MM:SS' UTC or ISO) as epoch ms; NaN if unreadable. */
function at(iso: string | null | undefined): number {
  if (!iso) return Number.NaN
  return new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).getTime()
}

/**
 * Place each side thread under the last message that was in the conversation
 * when it was opened (its `created_at`). A thread older than every message on
 * screen sits at the top; one with no readable time goes at the end. Threads
 * that share a spot are shown together, oldest first.
 */
export function placeSideThreads(items: ChatItem[], threads: readonly ChatThread[]): ChatItem[] {
  if (threads.length === 0) return items
  const firstTime = (it: ChatItem): number =>
    it.kind === 'message'
      ? at(it.m.created_at)
      : it.kind === 'threads'
        ? Number.NaN
        : it.kind === 'thread-activity'
          ? at(it.activity.last_reply.created_at)
          : at(it.messages[0]?.created_at)
  // slot -1 = before everything; slot i = after items[i].
  const slots = new Map<number, ChatThread[]>()
  const sorted = [...threads].sort((a, b) => (at(a.created_at) || 0) - (at(b.created_at) || 0) || a.id - b.id)
  for (const t of sorted) {
    const when = at(t.created_at)
    let slot = items.length - 1
    if (!Number.isNaN(when)) {
      slot = -1
      for (let i = 0; i < items.length; i++) {
        const start = firstTime(items[i])
        if (!Number.isNaN(start) && start > when) break
        slot = i
      }
    }
    const list = slots.get(slot) ?? []
    list.push(t)
    slots.set(slot, list)
  }
  const out: ChatItem[] = []
  const push = (slot: number) => {
    const list = slots.get(slot)
    if (list) out.push({ kind: 'threads', key: `threads-${list.map(t => t.id).join('-')}`, threads: list })
  }
  push(-1)
  items.forEach((it, i) => {
    out.push(it)
    push(i)
  })
  return out
}

/**
 * obj 902646: one row per reply thread, placed by its newest reply. Message ids
 * are one sequence over every lane, so the row goes after the last item that
 * starts before that reply: a reply newer than everything in the conversation
 * lands at the bottom. A newer reply in the same thread arrives as the same
 * thread with a later `last_reply`, so the row MOVES; there is never a second
 * one (a duplicate thread id keeps only its newest entry). A thread whose last
 * reply is older than everything on screen is left to the "N replies" line
 * under its parent, which is off screen too.
 */
export function placeThreadActivity(items: ChatItem[], activity: readonly ReplyThreadActivity[]): ChatItem[] {
  if (activity.length === 0) return items
  const firstId = (it: ChatItem): number =>
    it.kind === 'message' ? it.m.id : it.kind === 'feed' || it.kind === 'wakes' || it.kind === 'actions' ? it.messages[0]?.id ?? Number.NaN : Number.NaN
  const newest = new Map<number, ReplyThreadActivity>()
  for (const a of activity) {
    const seen = newest.get(a.thread_id)
    if (!seen || a.last_reply.id > seen.last_reply.id) newest.set(a.thread_id, a)
  }
  const slots = new Map<number, ReplyThreadActivity[]>()
  for (const a of [...newest.values()].sort((x, y) => x.last_reply.id - y.last_reply.id)) {
    let slot = -1
    for (let i = 0; i < items.length; i++) {
      const id = firstId(items[i])
      if (!Number.isNaN(id) && id < a.last_reply.id) slot = i
    }
    if (slot === -1) continue
    const list = slots.get(slot) ?? []
    list.push(a)
    slots.set(slot, list)
  }
  const out: ChatItem[] = []
  items.forEach((it, i) => {
    out.push(it)
    for (const a of slots.get(i) ?? []) out.push({ kind: 'thread-activity', key: `thread-activity-${a.thread_id}`, activity: a })
  })
  return out
}

/** The main conversation's timeline: notices left out, High Agency folds, action folds, card-wake folds, reply-thread activity, then side threads in place. */
export function buildTimeline(
  messages: ChatMessage[],
  sideThreads: readonly ChatThread[] = [],
  threadActivity: readonly ReplyThreadActivity[] = [],
  opts: FoldOptions = {},
): ChatItem[] {
  const shown = messages.filter(m => !isHiddenNotice(m))
  return placeSideThreads(placeThreadActivity(foldCardWakes(foldToolActions(foldFeedMessages(shown), opts)), threadActivity), sideThreads)
}
