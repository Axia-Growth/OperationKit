import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { botLiveLine, botLiveState, type BotStatusEntry, type BotStatusResponse } from '@operationkit/shared'
import { api } from '../../lib/api'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import { NEEDS_YOU_CHANGED_EVENT } from './DecisionQA'

/* ONE source for every "Needs you" number (obj 902546).

   Operator answered a decision and the badges kept the old count for up to 30 s:
   the top-nav badge re-read after the answer, but each bot's badge (Bots list
   row, bot chat header, Work panel) only on its own poll. Now:

   - Both server reads live here: GET /decisions/queue/count (the nav badge,
     per decision, with `ids`) and GET /agent-chat/bot-status (each bot's
     badge and the Bots total, per card, with `decision_cards`).
   - `markDecisionAnswered(id)` runs BEFORE the decide call goes out, so every
     badge that counted that decision drops in the same render. A failed call
     calls `unmarkDecisionAnswered(id)` and the count comes back.
   - Answered ids are subtracted from every response, so a poll that started
     before the answer cannot put the old number back. An id is forgotten once
     a read that STARTED after the answer no longer lists it.
   - Out-of-order replies: a reply older than the one already shown is dropped.
   - The server's `decisions_changed` WebSocket ping (and a BroadcastChannel
     between tabs of this browser) re-reads both at once; the 30 s poll stays
     as the fallback. */

export const NEEDS_YOU_POLL_MS = 30_000
/** How long an answered id is kept even if the server never confirms it (a slow or failed read). */
export const ANSWERED_TTL_MS = 5 * 60_000

interface QueueSnapshot {
  count: number
  /** Absent on an older server. */
  ids: number[] | null
  /** obj 902547: which agent (chat slug) each listed decision is about; null = no listed agent. */
  botOf?: Record<string, string | null> | null
  /** obj 902547: the server's per-agent counts, used only when `botOf` is absent. */
  byBot?: Record<string, number> | null
  /** Request sequence this reply belongs to. */
  seq: number
  /** When the request went out (ms). */
  startedAt: number
}

interface BotSnapshot {
  status: BotStatusResponse
  seq: number
  startedAt: number
}

interface Answered {
  /** When the person answered (ms). */
  at: number
  /** Request seq issued AFTER the answer was confirmed; a reply at or past it may forget the id. */
  confirmedSeq: number | null
}

export interface NeedsYouState {
  queue: QueueSnapshot | null
  bot: BotSnapshot | null
  answered: ReadonlyMap<number, Answered>
}

let state: NeedsYouState = { queue: null, bot: null, answered: new Map() }
const subscribers = new Set<() => void>()
let seq = 0

function emit(next: NeedsYouState): void {
  state = next
  for (const fn of [...subscribers]) fn()
}

function subscribe(fn: () => void): () => void {
  subscribers.add(fn)
  return () => {
    subscribers.delete(fn)
  }
}

function getState(): NeedsYouState {
  return state
}

/** Answered ids still hiding something, minus the expired ones. */
function liveAnswered(now = Date.now()): Map<number, Answered> {
  const out = new Map<number, Answered>()
  for (const [id, a] of state.answered) if (now - a.at < ANSWERED_TTL_MS) out.set(id, a)
  return out
}

/** Forget answered ids the server has caught up on (a read issued after the confirm no longer lists them). */
function settle(answered: Map<number, Answered>, replySeq: number, stillListed: (id: number) => boolean): Map<number, Answered> {
  for (const [id, a] of answered) {
    if (a.confirmedSeq != null && replySeq >= a.confirmedSeq && !stillListed(id)) answered.delete(id)
  }
  return answered
}

// ── derived numbers (pure; exported for tests) ──────────────────────────────

/** The nav badge: open decisions the person can answer, minus the ones just answered here. */
export function deriveQueueCount(s: NeedsYouState): number | null {
  if (!s.queue) return null
  if (s.queue.ids) return s.queue.ids.filter(id => !s.answered.has(id)).length
  // Older server (no ids): subtract answers made after that read went out.
  let n = s.queue.count
  for (const a of s.answered.values()) if (a.at >= s.queue.startedAt) n--
  return Math.max(0, n)
}

export interface NeedsYouSplit {
  /** Decisions per chat bot slug (the same decisions as the badge). */
  byBot: Record<string, number>
  /** Decisions about no listed agent (unowned, outside bots). */
  other: number
}

/**
 * obj 902547: the badge's decisions split by agent. Built from the SAME visible
 * ids as {@link deriveQueueCount}, so a decision answered here leaves its
 * agent's share at once and `sum(byBot) + other` is always the badge number.
 */
export function deriveQueueSplit(s: NeedsYouState): NeedsYouSplit {
  const out: NeedsYouSplit = { byBot: {}, other: 0 }
  if (!s.queue) return out
  if (s.queue.ids && s.queue.botOf) {
    for (const id of s.queue.ids) {
      if (s.answered.has(id)) continue
      const bot = s.queue.botOf[String(id)] ?? null
      if (bot) out.byBot[bot] = (out.byBot[bot] ?? 0) + 1
      else out.other++
    }
    return out
  }
  // No per-decision split (older server): the server's counts, any gap is "other".
  const total = deriveQueueCount(s) ?? 0
  let given = 0
  for (const [bot, n] of Object.entries(s.queue.byBot ?? {})) {
    out.byBot[bot] = n
    given += n
  }
  out.other = Math.max(0, total - given)
  return out
}

function cardsCleared(entry: BotStatusEntry, answered: ReadonlyMap<number, Answered>): string[] {
  const out: string[] = []
  for (const [card, ids] of Object.entries(entry.decision_cards ?? {})) {
    if (ids.length > 0 && ids.every(id => answered.has(id))) out.push(card)
  }
  return out
}

/** Bot status with every card whose only open decisions were just answered taken out of Needs you. */
export function deriveBotStatus(s: NeedsYouState): BotStatusResponse | null {
  if (!s.bot) return null
  const status = s.bot.status
  if (s.answered.size === 0) return status
  const gone = new Set<string>()
  const bots: Record<string, BotStatusEntry> = {}
  let changed = false
  for (const [slug, entry] of Object.entries(status.bots)) {
    const cleared = cardsCleared(entry, s.answered)
    if (!cleared.length) {
      bots[slug] = entry
      continue
    }
    changed = true
    for (const c of cleared) gone.add(c)
    const decisionCards = { ...(entry.decision_cards ?? {}) }
    for (const c of cleared) delete decisionCards[c]
    const counts = { ...entry.counts, needs_you: Math.max(0, entry.counts.needs_you - cleared.length) }
    const focusGone = entry.focus_id != null && cleared.includes(String(entry.focus_id))
    bots[slug] = {
      ...entry,
      counts,
      decision_cards: decisionCards,
      // The status dot and "Needs you on #…" line follow the count (same rule the server uses).
      state: entry.state === 'running' ? 'running' : botLiveState(counts),
      line: entry.state === 'waiting' ? botLiveLine(counts, focusGone || entry.focus_id == null ? null : { id: entry.focus_id }) : entry.line,
    }
  }
  if (!changed) return status
  return { ...status, bots, needs_you_total: Math.max(0, status.needs_you_total - gone.size) }
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function refreshNeedsYouQueue(): Promise<void> {
  const mySeq = ++seq
  const startedAt = Date.now()
  try {
    const r = await api.get<{ count: number; ids?: unknown; bot_of?: unknown; by_bot?: unknown }>('/decisions/queue/count')
    // A newer reply already landed: this one is stale.
    if (state.queue && state.queue.seq > mySeq) return
    const ids = Array.isArray(r.ids) ? r.ids.filter((x): x is number => typeof x === 'number') : null
    const count = typeof r.count === 'number' ? r.count : 0
    const listed = new Set(ids ?? [])
    const answered = ids ? settle(liveAnswered(), mySeq, id => listed.has(id)) : liveAnswered()
    const botOf = r.bot_of && typeof r.bot_of === 'object' ? (r.bot_of as Record<string, string | null>) : null
    const byBot = r.by_bot && typeof r.by_bot === 'object' ? (r.by_bot as Record<string, number>) : null
    emit({ ...state, queue: { count, ids, botOf, byBot, seq: mySeq, startedAt }, answered })
  } catch {
    /* keep the last number; the next tick retries */
  }
}

/** A runtime check, so an older server (no route, or an odd answer) leaves the sidebar as it was. */
export function isBotStatusResponse(v: unknown): v is BotStatusResponse {
  const r = v as BotStatusResponse | null
  return !!r && typeof r === 'object' && !!r.bots && typeof r.bots === 'object' && typeof r.needs_you_total === 'number'
}

export async function refreshBotStatus(): Promise<void> {
  const mySeq = ++seq
  const startedAt = Date.now()
  try {
    const r = await api.get<unknown>('/agent-chat/bot-status')
    if (!isBotStatusResponse(r)) return
    if (state.bot && state.bot.seq > mySeq) return
    // Only the queue read forgets answered ids (it lists every open one); the bot
    // read lists decision-only cards alone, so it never proves an id is gone.
    emit({ ...state, bot: { status: r, seq: mySeq, startedAt }, answered: liveAnswered() })
  } catch {
    /* leave it as it is */
  }
}

/** Re-read both now (a decision changed here, in another tab, or on the server). */
export function refreshNeedsYou(): void {
  // Nothing on screen shows a count: nothing to re-read.
  if (liveUsers === 0) return
  void refreshNeedsYouQueue()
  if (botStatusUsers > 0) void refreshBotStatus()
}

// ── the answer path ─────────────────────────────────────────────────────────

/** Drop `id` from every count at once (call BEFORE the decide request goes out). */
export function markDecisionAnswered(id: number): void {
  if (!Number.isInteger(id)) return
  const answered = liveAnswered()
  answered.set(id, { at: Date.now(), confirmedSeq: null })
  emit({ ...state, answered })
}

/**
 * The server accepted the answer (or said the decision was already cleared):
 * keep it out, re-read, and tell the other tabs.
 */
export function confirmDecisionAnswered(id: number, opts: { fromOtherTab?: boolean } = {}): void {
  const answered = liveAnswered()
  const a = answered.get(id) ?? { at: Date.now(), confirmedSeq: null }
  // Any read issued from here on may forget the id once it is gone server-side.
  answered.set(id, { ...a, confirmedSeq: seq + 1 })
  emit({ ...state, answered })
  refreshNeedsYou()
  // Only the tab that answered tells the others (never echo one back).
  if (!opts.fromOtherTab) postToOtherTabs(id)
}

/** The decide call failed: put the decision back in every count. */
export function unmarkDecisionAnswered(id: number): void {
  if (!state.answered.has(id)) return
  const answered = liveAnswered()
  answered.delete(id)
  emit({ ...state, answered })
}

// ── live: server ping + other tabs + poll ───────────────────────────────────

const CHANNEL = 'cc-needs-you'
let channel: BroadcastChannel | null = null

function postToOtherTabs(id: number): void {
  try {
    channel?.postMessage({ type: 'answered', id })
  } catch {
    /* no BroadcastChannel */
  }
}

let liveUsers = 0
let botStatusUsers = 0
let stopLive: (() => void) | null = null

function startLive(pollMs: number): () => void {
  const t = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    refreshNeedsYou()
  }, pollMs)
  const onFocus = () => refreshNeedsYou()
  window.addEventListener('focus', onFocus)
  // Anything else in this tab that changed a decision (loop review, a stale ask cleared).
  window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
  const onVisible = () => {
    if (document.visibilityState !== 'hidden') refreshNeedsYou()
  }
  document.addEventListener('visibilitychange', onVisible)
  const off = subscribeServerMessages(msg => {
    const type = (msg as { type?: string }).type
    if (type === 'decisions_changed') refreshNeedsYou()
    // A bot posted to a chat (a "needs you" post is one of those): the bot lines move.
    else if (type === 'agent_chat_unread' && botStatusUsers > 0) void refreshBotStatus()
  })
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL)
      channel.onmessage = (e: MessageEvent) => {
        const d = e.data as { type?: string; id?: unknown } | null
        if (d?.type === 'answered' && typeof d.id === 'number') {
          markDecisionAnswered(d.id)
          confirmDecisionAnswered(d.id, { fromOtherTab: true })
        }
      }
    }
  } catch {
    channel = null
  }
  return () => {
    clearInterval(t)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onFocus)
    document.removeEventListener('visibilitychange', onVisible)
    off()
    try {
      channel?.close()
    } catch {
      /* ignore */
    }
    channel = null
  }
}

function useLive(pollMs: number, wantsBot: boolean): void {
  useEffect(() => {
    liveUsers++
    if (wantsBot) botStatusUsers++
    if (!stopLive) stopLive = startLive(pollMs)
    if (wantsBot) void refreshBotStatus()
    else void refreshNeedsYouQueue()
    return () => {
      liveUsers--
      if (wantsBot) botStatusUsers--
      if (liveUsers === 0 && stopLive) {
        stopLive()
        stopLive = null
      }
    }
  }, [pollMs, wantsBot])
}

// ── hooks ───────────────────────────────────────────────────────────────────

/** The top-nav Needs you number (decisions), or null before the first read. */
export function useNeedsYouCount(pollMs = NEEDS_YOU_POLL_MS): { count: number | null; refresh: () => Promise<void> } {
  useLive(pollMs, false)
  const s = useSyncExternalStore(subscribe, getState, getState)
  const count = useMemo(() => deriveQueueCount(s), [s])
  return { count, refresh: refreshNeedsYouQueue }
}

/**
 * obj 902547: the ONE Needs-you number with its per-agent split — the nav
 * badge's count, and the same decisions by agent for the Agents page.
 */
export function useNeedsYouCounts(pollMs = NEEDS_YOU_POLL_MS): { count: number | null; byBot: Record<string, number>; other: number; refresh: () => Promise<void> } {
  useLive(pollMs, false)
  const s = useSyncExternalStore(subscribe, getState, getState)
  const count = useMemo(() => deriveQueueCount(s), [s])
  const split = useMemo(() => deriveQueueSplit(s), [s])
  return { count, byBot: split.byBot, other: split.other, refresh: refreshNeedsYouQueue }
}

/** Every bot's live line + Needs you counts, with just-answered decisions already taken out. */
export function useBotStatusStore(pollMs = NEEDS_YOU_POLL_MS): { status: BotStatusResponse | null; refresh: () => Promise<void> } {
  useLive(pollMs, true)
  const s = useSyncExternalStore(subscribe, getState, getState)
  // Memoised on the store snapshot, so a consumer's effect deps stay stable between changes.
  const status = useMemo(() => deriveBotStatus(s), [s])
  return { status, refresh: refreshBotStatus }
}

/** Tests only: forget everything (module state outlives a render). */
export function resetNeedsYouStoreForTests(): void {
  state = { queue: null, bot: null, answered: new Map() }
  seq = 0
  if (stopLive) stopLive()
  stopLive = null
  liveUsers = 0
  botStatusUsers = 0
}

// Module state outlives a test; the shared test setup calls every hook in this
// list after each test (registered here, not imported there, so a test's
// vi.mock of lib/api still applies to this module).
;((globalThis as { __ccTestResets?: Array<() => void> }).__ccTestResets ??= []).push(resetNeedsYouStoreForTests)

/** Tests only. */
export function needsYouStateForTests(): NeedsYouState {
  return state
}
