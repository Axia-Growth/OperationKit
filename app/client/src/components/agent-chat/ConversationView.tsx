import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, Copy, Link2, MessageSquareReply } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { MESSAGE_LINK_PARAM, chatMessageLinkPath, needsYouNow, type BotStatusEntry, type ChatReactionEmoji } from '@operationkit/shared'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { useDrillIn } from '../../lib/foldLayout'
import { useOnScreenKeyboard } from '../../hooks/useOnScreenKeyboard'
import { Alert, Button, Toast, cn } from '../ui'
import { copyText } from '../ui/CopyButton'
import { ThinkingIndicator } from '../design/primitives'
import { AgentAvatar, UserBubble } from './ChatItems'
import { ContextMenu, type MenuAnchor } from './ContextMenu'
import { ReplyThreadPanel } from './ReplyThreadPanel'
import { BotWorkPanel } from './BotWorkPanel'
import { isWorkView, workChipLabel, type BotView, type ThreadSelection, type WorkView } from './bot-chat-panels'
import { AgentInfoPanel } from './AgentInfoPanel'
import { BotSettingsPanel, isBotSettingsTab } from './BotSettingsPanel'
import { singleWorkspace, useLoopsSummary } from '../loops/loops-api'
import { useNeedsYouCounts } from '../decisions/needsYouStore'
import { BotNeedsYouPanel } from './BotNeedsYouPanel'
import { TeamFeedPanel } from './TeamFeedPanel'
import { NeedsYouMessage, isNeedsYouMessage } from './NeedsYouMessage'
import { ConversationHeader } from './ConversationHeader'
import { ConversationComposer } from './ConversationComposer'
import { FoldedActions, FoldedActivity, FoldedCardWakes, MessageRow, MessagesSkeleton, SideThreadLinks, ThreadActivityRow, ThreadableMessage } from './MessageRow'
import { useConversationLane } from './useConversationLane'
import {
  COMPOSER_MAX_PX,
  LOAD_OLDER_PX,
  STICK_TO_END_PX,
  THREAD_PANE_CLASS,
  composerPhoneMax,
  suggestionsFor,
  type PanelRequest,
} from './chat-helpers'
import type { AgentsResponse, ChatAgentInfo, ChatMessage, ReplyThreadSummary, ThreadResponse } from './types'

export interface ConversationProps {
  agent: ChatAgentInfo
  listCollapsed?: boolean
  onToggleList?: () => void
  view?: BotView
  thread?: ThreadSelection
  /** obj 902802: the reply thread's parent message id from `?reply=<id>`, or null. */
  replyParam?: number | null
  /** obj 902802: tells the URL which reply thread (if any) is open. */
  onReplyParam?: (id: number | null, opts?: { replace?: boolean }) => void
  workspace?: string
  onPanel?: (next: PanelRequest, opts?: { replace?: boolean }) => void
  live?: BotStatusEntry
  onBack: () => void
  initialText?: string
  /** obj 905393: the signed-in person; unsent drafts are kept under their id only. */
  draftOwner?: number | null
  meta?: AgentsResponse
  isAdmin?: boolean
  onAgentChanged?: (a: ChatAgentInfo) => void
  onActivity?: () => void
}

export function Conversation({
  agent,
  onBack,
  initialText = '',
  draftOwner = null,
  meta,
  isAdmin = false,
  onAgentChanged,
  onActivity,
  view = 'chat',
  thread: threadSel = null,
  replyParam = null,
  onReplyParam,
  onPanel,
  live,
  workspace,
  listCollapsed = false,
  onToggleList,
}: ConversationProps) {
  const loopsWorkspace = singleWorkspace(workspace)
  const { summary: loopSummary, enabled: loopsOn } = useLoopsSummary({ workspace: loopsWorkspace, ownerBot: agent.slug })
  const needs = useNeedsYouCounts({ workspace: loopsWorkspace })
  const workView: WorkView | null = isWorkView(view) ? view : null
  const workOpen = workView !== null
  const setupOpen = view === 'setup' && !!meta?.tool_catalog
  const panel = useCallback((next: PanelRequest, opts?: { replace?: boolean }) => onPanel?.(next, opts), [onPanel])

  const [infoOpen, setInfoOpen] = useState(false)
  const [needsOpen, setNeedsOpen] = useState(false)
  const [teamFeedOpen, setTeamFeedOpen] = useState(false)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [messageMenu, setMessageMenu] = useState<{ message: ChatMessage; summary?: ReplyThreadSummary; anchor: MenuAnchor } | null>(null)
  const [toast, setToast] = useState<{ tone: 'verify' | 'alarm'; text: string } | null>(null)
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2500)
    return () => clearTimeout(t)
  }, [toast])
  const closeAuxiliaryPanels = useCallback(() => {
    setInfoOpen(false)
  }, [])

  const narrow = useMediaQuery('(max-width: 639px)')
  const drill = useDrillIn()
  const keyboard = useOnScreenKeyboard()
  const compact = narrow && keyboard.open && view === 'chat' && threadSel === null
  const composerMax = !(keyboard.touch && narrow)
    ? COMPOSER_MAX_PX
    : composerPhoneMax(keyboard.height !== null && keyboard.height < 400 ? 5 : 6)
  const noHover = useMediaQuery('(hover: none)')
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)

  const lane = useConversationLane({
    agent,
    initialText,
    draftOwner,
    view,
    threadSel,
    panel,
    onActivity,
    onCloseAuxiliaryPanels: closeAuxiliaryPanels,
    inputRef: input,
  })

  // obj 902802 (L-27 C4): `?reply=<id>` drives the open reply thread. The URL
  // wins on a mismatch (a reload, or the browser's Back/forward landing on a
  // different value): open or close to match it, rather than re-asserting the
  // in-memory pane. `openReplyThreadByParentId` is async (it fetches the
  // thread from the server), so `hydratingReply` tracks the id we are
  // currently fetching — the sync-out effect below must not treat that
  // in-flight gap (lane.replyThread still null) as a local close and clobber
  // the URL before the fetch lands.
  const openReplyThreadByParentId = lane.openReplyThreadByParentId
  const setReplyThread = lane.setReplyThread
  const hydratingReply = useRef<number | null>(null)
  const [hydrationSettled, setHydrationSettled] = useState(0)
  useEffect(() => {
    if (replyParam == null) {
      if (lane.replyThread) setReplyThread(null)
      return
    }
    if (lane.replyThread?.parent.id === replyParam) return
    if (hydratingReply.current === replyParam) return
    hydratingReply.current = replyParam
    void openReplyThreadByParentId(replyParam).finally(() => {
      hydratingReply.current = null
      setHydrationSettled(n => n + 1)
    })
    // Only the URL's own change (or the lane settling) should re-run this; the
    // sync-out effect below is what pushes a locally-opened thread to the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyParam])

  // Sync a locally-opened/closed reply thread (clicking "Reply in thread", a
  // recent-activity row, or the panel's own Close/Back) out to the URL. Skip
  // while a URL-driven hydration is still in flight for the current param —
  // otherwise the pre-fetch null would clear `?reply=<id>` out from under it.
  const replyThreadParentId = lane.replyThread?.parent.id ?? null
  useEffect(() => {
    if (hydratingReply.current != null) return
    if (replyThreadParentId === (replyParam ?? null)) return
    onReplyParam?.(replyThreadParentId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyThreadParentId, hydrationSettled])

  // obj 905392: "Copy link" on a message, and opening such a link (`?message=<id>`).
  // Both handlers keep one identity for the life of the view, so a row's actions are not redrawn with the list.
  const slugRef = useRef(agent.slug)
  slugRef.current = agent.slug
  const copyMessageLink = useCallback((id: number) => {
    const url = `${window.location.origin}${chatMessageLinkPath(slugRef.current, id)}`
    void copyText(url).then(ok => setToast({ tone: ok ? 'verify' : 'alarm', text: ok ? 'Copied link to message' : 'Could not copy the link' }))
  }, [])
  const reactRef = useRef(lane.react)
  reactRef.current = lane.react
  const reactToMessage = useCallback((id: number, emoji: ChatReactionEmoji, on: boolean) => void reactRef.current(id, emoji, on), [])
  const [linkParams, setLinkParams] = useSearchParams()
  const linkedRaw = Number(linkParams.get(MESSAGE_LINK_PARAM))
  const linkedId = Number.isSafeInteger(linkedRaw) && linkedRaw > 0 ? linkedRaw : null
  /** The linked message waiting to be scrolled to once its row is on the page. */
  const [reveal, setReveal] = useState<number | null>(null)
  const [highlightId, setHighlightId] = useState<number | null>(null)
  const linkHandled = useRef<string | null>(null)
  const locateLinkedMessage = lane.locateLinkedMessage
  const laneLoaded = !!lane.thread
  useEffect(() => {
    if (linkedId === null || !laneLoaded) return
    const tag = `${agent.slug}:${linkedId}`
    if (linkHandled.current === tag) return
    linkHandled.current = tag
    void locateLinkedMessage(linkedId).then(loc => {
      // The link has done its job: drop it from the address so a reload opens the chat normally.
      setLinkParams(p => {
        const next = new URLSearchParams(p)
        next.delete(MESSAGE_LINK_PARAM)
        return next
      }, { replace: true })
      if (!loc) {
        setToast({ tone: 'alarm', text: 'That message is not available' })
        return
      }
      if (loc.thread_id === null) setReveal(loc.message_id)
      else if (loc.parent_message_id !== null) void openReplyThreadByParentId(loc.parent_message_id)
      else panel({ thread: loc.thread_id })
    })
    // `linkHandled` makes this run once per link: a later render with a new handler identity returns early above.
  }, [linkedId, laneLoaded, agent.slug, locateLinkedMessage, setLinkParams, openReplyThreadByParentId, panel])
  /** A linked message is being located or revealed. A ref, so reading it does not re-run the scroll effect below. */
  const linkPending = useRef(false)
  linkPending.current = reveal !== null || linkedId !== null
  useEffect(() => {
    if (highlightId === null) return
    const t = setTimeout(() => setHighlightId(null), 2500)
    return () => clearTimeout(t)
  }, [highlightId])

  // Scroll pinning: open at newest message before paint, smooth-scroll new arrivals.
  const scrolledFor = useRef<string | null>(null)
  /** obj 905146: distance from the bottom when an older page was asked for, to restore after it lands. */
  const olderAnchor = useRef<{ fromEnd: number } | null>(null)
  const { hasOlder, loadingOlder, loadOlder } = lane
  // obj 905391: there is no button. The page above is read by itself when the
  // person gets near the top (wheel, touch, keyboard or scrollbar all fire `scroll`).
  const loadedCount = lane.thread?.messages.length ?? 0
  /** How many messages were loaded when the page above was last asked for by the fill-up effect below. */
  const askedAt = useRef(-1)
  const readPageAbove = useCallback(() => {
    const el = scroller.current
    if (!hasOlder || loadingOlder) return
    askedAt.current = loadedCount
    olderAnchor.current = { fromEnd: el ? el.scrollHeight - el.scrollTop : 0 }
    void loadOlder()
  }, [hasOlder, loadingOlder, loadOlder, loadedCount])
  const hasThread = !!lane.thread
  // obj 902646: a new reply in a thread moves its row to the bottom; follow it like a new message.
  const newestThreadReply = lane.thread?.thread_activity?.reduce((max, a) => Math.max(max, a.last_reply.id), 0) ?? 0
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (unreadOnly) {
      el.scrollTop = 0
      return
    }
    if (scrolledFor.current !== lane.msgKey) {
      if (!hasThread) return
      scrolledFor.current = lane.msgKey
      el.scrollTop = el.scrollHeight
      return
    }
    // obj 905146: an OLDER page added above is not a new arrival. Keep the row
    // the person was reading where it was instead of jumping to the newest.
    if (olderAnchor.current) {
      el.scrollTop = el.scrollHeight - olderAnchor.current.fromEnd
      olderAnchor.current = null
      return
    }
    // obj 905392: a linked message is about to be scrolled to; do not pull to the newest.
    if (linkPending.current) return
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [lane.msgKey, hasThread, unreadOnly, lane.thread?.messages.length, lane.pendingBubble, lane.outboxBubbles.length, newestThreadReply])

  // obj 905392: once the linked message's row exists, bring it into view and mark it briefly.
  useLayoutEffect(() => {
    if (reveal === null) return
    const row = scroller.current?.querySelector(`[data-testid="threadable-message"][data-message-id="${reveal}"]`)
    if (!row) return
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center' })
    wasAtEnd.current = false
    setHighlightId(reveal)
    setReveal(null)
  }, [reveal, lane.thread?.messages.length])

  const wasAtEnd = useRef(true)
  const onListScroll = () => {
    const el = scroller.current
    if (el) wasAtEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_END_PX
    // obj 905146: near the top of what is loaded, read the page above it.
    // obj 905391: the person may keep scrolling while a page is on its way; hold the place they are at NOW.
    if (el && olderAnchor.current) olderAnchor.current = { fromEnd: el.scrollHeight - el.scrollTop }
    if (el && !unreadOnly && scrolledFor.current === lane.msgKey && el.scrollTop < LOAD_OLDER_PX) readPageAbove()
  }
  // obj 905391: with no button, a page that leaves the view still at the top (rows
  // too short to fill the list, so there is nothing to scroll) reads the next one
  // by itself. It asks once per page that landed (`askedAt`), so a failed read never loops.
  useEffect(() => {
    const el = scroller.current
    if (!el || unreadOnly || !hasOlder || loadingOlder || scrolledFor.current !== lane.msgKey) return
    if (askedAt.current === loadedCount) return
    // clientHeight is 0 while the list is hidden (and in a DOM with no layout): nothing to fill.
    if (el.clientHeight > 0 && el.scrollTop < LOAD_OLDER_PX) readPageAbove()
  }, [loadedCount, hasOlder, loadingOlder, lane.msgKey, unreadOnly, readPageAbove])
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && !unreadOnly && wasAtEnd.current) el.scrollTop = el.scrollHeight
  // obj 902646: opening the thread pane narrows the column and re-wraps the last rows; stay at the end.
  }, [unreadOnly, compact, keyboard.height, lane.images.length, lane.replyThread?.threadId, lane.sideId])

  const renderMessage = (m: ChatMessage, t: ThreadResponse | null, key: string): ReactNode => {
    if (isNeedsYouMessage(m)) return <NeedsYouMessage m={m} agent={agent} />
    const own = t === lane.thread
    const draft = m.meta?.draft_id ? (own ? lane.drafts.get(m.meta.draft_id) : t?.drafts.find(d => d.id === m.meta?.draft_id)) : undefined
    const card = m.tool_name === 'create_objective' && m.meta?.objective_id ? (own ? lane.cards.get(m.meta.objective_id) : t?.cards.find(c => c.id === m.meta?.objective_id)) : undefined
    const followup = own && m.tool_name === 'schedule_followup' && m.meta?.ok !== false && m.meta?.followup_id ? lane.followups.get(m.meta.followup_id) : undefined
    return (
      <MessageRow
        m={m}
        agent={agent}
        draft={draft}
        card={card}
        followup={followup}
        onCancelFollowup={lane.cancelFollowup}
        onSend={d => lane.draftAction(`/agent-chat/drafts/${d.id}/send`, undefined, 'post', key)}
        onDiscard={d => lane.draftAction(`/agent-chat/drafts/${d.id}/discard`, undefined, 'post', key)}
        onSave={(d, patch) => lane.draftAction(`/agent-chat/drafts/${d.id}`, patch, 'put', key)}
        onContinue={own && !lane.working && m.id === lane.continuableId ? () => void lane.send('Continue from where you stopped.', [], m.id) : undefined}
      />
    )
  }

  // obj 902783 + L-27 A5+C4(A): the bot chat header and Work panel read the SAME
  // live workspace-scoped true-blocker count as the nav badge and BotSidebar
  // (open decisions + non-decision blockers such as Needs access, needs_secret,
  // over_ceiling, approval_beyond_grant, blocker, and unstick_stage='person' loops),
  // falling back to bot-status only before /decisions/queue/count loads.
  const needsYou = needs.count !== null ? (needs.byBot[agent.slug] ?? 0) : needsYouNow(live?.counts)
  const readyForReview = live?.counts.review_only ?? 0
  const runs = live ? live.counts.running + live.counts.review + live.counts.queued : undefined
  const loopsCount = loopsOn === true && loopSummary ? loopSummary.active : undefined
  const workLabel = workChipLabel(loopsCount, runs)
  const paneOpen = lane.replyThread !== null || lane.sideId !== null
  const sheetOpen = setupOpen || (drill && (paneOpen || workOpen))
  const openSide = (t: ThreadSelection) => panel({ thread: t })

  return (
    <section aria-label={`Conversation with ${agent.name}`} className="relative flex h-full min-h-0 min-w-0 flex-col">
      <ConversationHeader
        agent={agent}
        compact={compact}
        sheetOpen={sheetOpen}
        listCollapsed={listCollapsed}
        onToggleList={onToggleList}
        onBack={onBack}
        needsYou={needsYou}
        readyForReview={readyForReview}
        needsOpen={needsOpen}
        onToggleNeeds={() => setNeedsOpen(v => !v)}
        workOpen={workOpen}
        workLabel={workLabel}
        loopsOn={loopsOn}
        onPanel={panel}
        hasToolCatalog={!!meta?.tool_catalog}
        spokenSupported={lane.spoken.supported}
        spokenOn={lane.spoken.on}
        onToggleSpoken={() => lane.spoken.setOn(!lane.spoken.on)}
        infoOpen={infoOpen}
        onToggleInfo={() => setInfoOpen(o => !o)}
        threads={lane.threads}
        onOpenSide={openSide}
        canClear={!!lane.thread?.messages.length && !lane.working}
        onClear={() => void lane.clear()}
        unreadThreadCount={lane.unreadThreads.length}
        unreadOnly={unreadOnly}
        onToggleUnreadOnly={() => setUnreadOnly(v => !v)}
        teamFeedOpen={teamFeedOpen}
        onToggleTeamFeed={() => setTeamFeedOpen(v => !v)}
      />

      {infoOpen && (
        <AgentInfoPanel
          id="agent-info-panel"
          agent={agent}
          prompts={suggestionsFor(agent)}
          onLoaded={a => onAgentChanged?.(a)}
          onClose={() => setInfoOpen(false)}
          onUsePrompt={p => {
            lane.setText(p)
            setInfoOpen(false)
            input.current?.focus()
          }}
        />
      )}

      <div className="flex min-h-0 flex-1 xl:relative" data-testid="chat-with-thread">
        <div className={cn('relative flex min-h-0 min-w-0 flex-1 flex-col', sheetOpen && 'invisible')} data-testid="chat-column">
          {teamFeedOpen && agent.access?.visibility === 'team' && (
            <div id="team-feed-panel" className="max-h-[50%] shrink-0 overflow-y-auto">
              <TeamFeedPanel slug={agent.slug} />
            </div>
          )}
          {needsOpen && needsYou > 0 && (
            <div id="bot-needs-you-panel" className="max-h-[50%] shrink-0 overflow-y-auto">
              <BotNeedsYouPanel
                slug={agent.slug}
                botName={agent.name}
                workspace={loopsWorkspace}
                onOpenRuns={() => { setNeedsOpen(false); panel({ view: 'work' }) }}
                onChanged={() => { void needs.refresh() }}
              />
            </div>
          )}

          <div
            ref={scroller}
            onScroll={onListScroll}
            data-testid="chat-message-list"
            // obj 905391: focusable, so Page Up / Home / arrow keys scroll it (and read older pages) without a mouse.
            tabIndex={0}
            aria-label="Conversation"
            className={cn(
              'relative min-h-0 flex-1 overflow-y-auto overflow-x-clip px-3 sm:px-6',
              // --chat-pad-bottom: a row pinned to the bottom of the list (the breakdown card's Approve row) sits over this padding.
              compact ? 'py-0' : 'py-4 [--chat-pad-bottom:1rem]',
            )}
            aria-live="polite"
          >
            <div className={cn('mx-auto flex max-w-[760px] flex-col gap-3', compact && 'py-1.5')}>
              {lane.loadError && <Alert tone="alarm">{lane.loadError}</Alert>}
              {!lane.thread && !lane.loadError && <MessagesSkeleton />}
              {lane.thread && !unreadOnly && lane.thread.messages.length === 0 && !lane.pending && (
                <div className="flex flex-col items-center gap-4 py-10 text-center">
                  <AgentAvatar agent={agent} size="lg" />
                  <div className="space-y-1">
                    <p className="font-display text-lg font-semibold text-fg-0">Start a conversation with {agent.name}</p>
                    <p className="mx-auto max-w-[46ch] text-sm leading-relaxed text-fg-2">{agent.about?.description || agent.description}</p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    {suggestionsFor(agent).map(s => (
                      <button
                        key={s}
                        onClick={() => void lane.send(s)}
                        className="min-h-[44px] rounded-full border border-line bg-surface-1 px-4 text-sm text-fg-1 transition-all duration-fast hover:-translate-y-px hover:border-line-strong hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setInfoOpen(true)}
                    className="text-sm text-accent underline-offset-2 hover:text-accent-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                  >
                    How to use {agent.name}
                  </button>
                  {agent.source === 'demo' && <p className="text-xs text-fg-2">Demo agent: the inbox, calendar and notes are made-up sample data.</p>}
                </div>
              )}
              {lane.thread && unreadOnly ? (
                <div className="flex flex-col gap-3" data-testid="unread-threads-view">
                  <div className="flex items-center justify-between gap-2 text-xs text-fg-2">
                    <span>
                      {lane.unreadThreads.length === 0
                        ? 'No unread threads'
                        : `${lane.unreadThreads.length} unread ${lane.unreadThreads.length === 1 ? 'thread' : 'threads'}`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setUnreadOnly(false)}
                      className="rounded-md px-1.5 py-0.5 font-medium text-accent-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                    >
                      Show full conversation
                    </button>
                  </div>
                  {lane.unreadThreads.length === 0 ? (
                    <div
                      data-testid="unread-threads-empty"
                      className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-line bg-surface-1/60 px-4 py-10 text-center"
                    >
                      <p className="text-sm font-medium text-fg-0">No unread threads</p>
                      <p className="max-w-[36ch] text-xs text-fg-2">
                        Threads with unread replies from {agent.name} will show up here.
                      </p>
                      <Button size="sm" variant="secondary" onClick={() => setUnreadOnly(false)}>
                        Show full conversation
                      </Button>
                    </div>
                  ) : (
                    lane.unreadThreads.map(a => (
                      <ThreadActivityRow
                        key={`unread-thread-${a.thread_id}`}
                        activity={a}
                        agent={agent}
                        open={lane.replyThread?.threadId === a.thread_id}
                        onOpen={() => void lane.openReplyThreadById(a.parent_message_id, a.thread_id, lane.thread?.messages.find(x => x.id === a.parent_message_id))}
                      />
                    ))
                  )}
                </div>
              ) : null}
              {/* obj 905391: one fixed-height row above the messages, so nothing below it moves when
                  its text changes: empty while there is more above, a small loading line while a page
                  is read, and a plain marker at the very first message. */}
              {lane.thread && !unreadOnly && (hasOlder || lane.thread.messages.length > 0) && (
                <div className="flex h-8 items-center justify-center text-xs text-fg-3" data-testid="chat-history-edge">
                  {loadingOlder ? (
                    <span role="status" className="inline-flex items-center gap-2" data-testid="older-messages-loading">
                      <span aria-hidden className="h-3 w-3 animate-spin rounded-full border-2 border-line border-t-accent motion-reduce:animate-none" />
                      Loading earlier messages…
                    </span>
                  ) : !hasOlder ? (
                    <span data-testid="conversation-start">Start of the conversation</span>
                  ) : null}
                </div>
              )}
              {lane.thread && !unreadOnly && lane.timeline.map(item => {
                if (item.kind === 'feed') {
                  return <FoldedActivity key={item.key} messages={item.messages} agent={agent} onOpenActivity={() => panel({ view: 'activity' })} />
                }
                if (item.kind === 'actions') {
                  return <FoldedActions key={item.key} messages={item.messages} render={m => renderMessage(m, lane.thread, lane.msgKey)} />
                }
                if (item.kind === 'wakes') {
                  return (
                    <FoldedCardWakes
                      key={item.key}
                      messages={item.messages}
                      agent={agent}
                      render={m => renderMessage(m, lane.thread, lane.msgKey)}
                      onOpenThread={lane.cardWakesThread ? () => openSide(lane.cardWakesThread!.id) : undefined}
                    />
                  )
                }
                if (item.kind === 'thread-activity') {
                  const a = item.activity
                  return (
                    <ThreadActivityRow
                      key={item.key}
                      activity={a}
                      agent={agent}
                      open={lane.replyThread?.threadId === a.thread_id}
                      onOpen={() => void lane.openReplyThreadById(a.parent_message_id, a.thread_id, lane.thread?.messages.find(x => x.id === a.parent_message_id))}
                    />
                  )
                }
                if (item.kind === 'threads') {
                  return <SideThreadLinks key={item.key} threads={item.threads} openId={lane.sideId} onOpen={openSide} />
                }
                const m = item.m
                if (m.role !== 'user' && m.role !== 'assistant') return <div key={m.id} className="contents">{renderMessage(m, lane.thread, lane.msgKey)}</div>
                const summary = lane.thread?.reply_threads?.[String(m.id)]
                const pendingThreadId = lane.pendingAutoThreads[m.id]
                const resolvedSummary = summary ?? (pendingThreadId !== undefined ? { thread_id: pendingThreadId, reply_count: 0, last_reply_at: null } : undefined)
                return (
                  <ThreadableMessage
                    key={m.id}
                    m={m}
                    summary={summary}
                    pendingThreadId={pendingThreadId}
                    open={lane.replyThread?.parent.id === m.id}
                    alwaysShowAction={noHover}
                    onReply={() => void lane.openReplyThread(m, resolvedSummary)}
                    onOpenMenu={anchor => setMessageMenu({ message: m, summary: resolvedSummary, anchor })}
                    reactions={lane.thread?.reactions?.[String(m.id)]}
                    onReact={reactToMessage}
                    onCopyLink={copyMessageLink}
                    highlighted={highlightId === m.id}
                  >
                    {renderMessage(m, lane.thread, lane.msgKey)}
                  </ThreadableMessage>
                )
              })}
              {lane.pendingBubble && (
                <UserBubble
                  m={{ content: lane.pendingBubble.text, created_at: new Date().toISOString(), images: lane.pendingBubble.images.map((i, n) => ({ id: -1 - n, name: i.name, media_type: i.media_type, size: i.size, url: i.dataUrl })) }}
                />
              )}
              {lane.working && (
                <div className="flex items-center gap-2.5" data-testid="bot-working">
                  <AgentAvatar agent={agent} size="sm" />
                  <ThinkingIndicator label={`${agent.name} is working…`} tone="fg-2" />
                </div>
              )}
              {lane.working && lane.thread?.turn_job?.background && (
                <p className="ml-9 text-xs text-fg-2" data-testid="background-note">
                  Working in the background: step {Math.min(lane.thread.turn_job.steps + 1, lane.thread.turn_job.max_steps)} of up to {lane.thread.turn_job.max_steps}, {lane.thread.turn_job.max_minutes} minutes at most.
                  You can leave this page. Each action shows here as it happens and the answer is posted in this chat.
                </p>
              )}
              {lane.queuedRows.map(m => <UserBubble key={m.id} m={m} queued held={!!m.meta?.held} onRemove={() => void lane.removeQueued(m.id)} />)}
              {lane.outboxBubbles.map(o => (
                <UserBubble
                  key={`out-${o.key}`}
                  sending
                  m={{ content: o.text, created_at: '', images: o.images.map((i, n) => ({ id: -1 - n, name: i.name, media_type: i.media_type, size: i.size, url: i.dataUrl })) }}
                />
              ))}
              {lane.queuedCount > 0 && (
                <p className="self-end text-right text-xs text-fg-2" data-testid="queue-note">
                  {lane.working
                    ? lane.queuedRows.some(m => !m.meta?.held && !m.meta?.queue_next)
                      ? `${agent.name} is working. ${lane.queuedCount === 1 ? 'Your message joins' : `Your ${lane.queuedCount} messages join`} what it is doing now, at its next step.`
                      : `${agent.name} is mid-task. ${lane.queuedCount === 1 ? 'Your message goes' : `Your ${lane.queuedCount} messages go`} to it next, in order.`
                    : `Sending ${lane.queuedCount === 1 ? 'your queued message' : `your ${lane.queuedCount} queued messages`}…`}
                </p>
              )}
              {lane.heldRows.length > 0 && (
                <p className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 self-end text-right text-xs text-fg-2" data-testid="held-note">
                  <span>
                    You stopped the reply, so {lane.heldRows.length === 1 ? 'this message was' : `these ${lane.heldRows.length} messages were`} not sent to {agent.name}.
                  </span>
                  <button
                    type="button"
                    data-testid="held-send-now"
                    onClick={() => void lane.sendHeld()}
                    className="min-h-[32px] rounded-md border border-line bg-surface-0 px-2.5 py-1 text-sm font-medium text-fg-0 transition-colors duration-fast hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                  >
                    Send now
                  </button>
                  <button
                    type="button"
                    data-testid="held-discard"
                    onClick={() => void lane.discardHeld()}
                    className="min-h-[32px] rounded-md border border-line bg-surface-0 px-2.5 py-1 text-sm font-medium text-fg-0 transition-colors duration-fast hover:border-line-strong hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                  >
                    Discard
                  </button>
                </p>
              )}
            </div>
          </div>

          <ConversationComposer
            agent={agent}
            msgKey={lane.msgKey}
            text={lane.text}
            onChangeText={val => {
              lane.setText(val)
              if (!val.trim()) lane.setVoiceDraft(false)
            }}
            images={lane.images}
            onRemoveImage={key => lane.setImages(cur => cur.filter(x => x.key !== key))}
            onAddFiles={files => void lane.addFiles(files)}
            onPaste={lane.onPaste}
            isDragging={lane.isDragging}
            dropProps={lane.dropProps}
            compact={compact}
            composerMax={composerMax}
            keyboardTouch={keyboard.touch}
            keyboardHeight={keyboard.height}
            inputRef={input}
            scrollerRef={scroller}
            sendError={lane.sendError}
            notice={lane.notice}
            askAgain={lane.askAgain}
            onDismissAskAgain={() => lane.setAskAgain(null)}
            onConfirmSendAgain={lane.confirmSendAgain}
            working={lane.working}
            stopping={lane.stopping}
            queuedCount={lane.queuedCount}
            queuedRowCount={lane.queuedRows.length}
            onStop={() => void lane.stop()}
            onDiscardQueued={n => void lane.discardQueued(n)}
            onSend={() => {
              // obj 902802 (L-27 spec item 5): sending from Main while the
              // "Unread threads" filter is showing would otherwise hide the
              // message just sent (and its inline reply) behind that filter.
              if (unreadOnly) setUnreadOnly(false)
              void lane.send(lane.text)
            }}
            onQueue={() => {
              if (unreadOnly) setUnreadOnly(false)
              void lane.send(lane.text, undefined, undefined, false, undefined, true)
            }}
            dictation={lane.dictation}
            voiceDraft={lane.voiceDraft}
            onSilenceSpoken={lane.spoken.silence}
          />
        </div>

        {lane.replyThread ? (
          <ReplyThreadPanel
            key={`reply-${lane.replyThread.threadId}`}
            agent={agent}
            threadId={lane.replyThread.threadId}
            parent={lane.replyThread.parent}
            renderMessage={renderMessage}
            onClose={() => lane.setReplyThread(null)}
            onChanged={() => void lane.load()}
            onActivity={onActivity}
            className={THREAD_PANE_CLASS}
            draftOwner={draftOwner}
          />
        ) : lane.sideId !== null ? (
          <ReplyThreadPanel
            key={`side-${lane.sideId}`}
            agent={agent}
            threadId={lane.sideId}
            sideThread={{
              title: lane.sideThread?.title ?? 'Side thread',
              pinned: lane.sideThread?.pinned,
              ...(lane.sideThread
                ? {
                    onRename: (next: string) => lane.renameSideThread(lane.sideThread!, next),
                    onClear: () => lane.clearSideThread(lane.sideThread!),
                    onArchive: () => lane.closeSideThread(lane.sideThread!),
                  }
                : {}),
            }}
            renderMessage={renderMessage}
            onClose={() => panel(null)}
            onChanged={() => void lane.loadThreads()}
            onActivity={onActivity}
            className={THREAD_PANE_CLASS}
            draftOwner={draftOwner}
          />
        ) : null}

        {workView && (
          <BotWorkPanel
            agent={agent}
            view={workView}
            onView={v => panel({ view: v }, { replace: true })}
            onClose={() => panel(null)}
            loopsOn={loopsOn === true || (loopsOn === undefined && workView === 'loops')}
            loopsWorkspace={loopsWorkspace}
            loopSummary={loopSummary}
            runs={runs}
            needsYou={needsYou}
            readyForReview={readyForReview}
            bots={meta?.agents}
            onStartLoop={() => {
              panel(null)
              lane.setText(t => (t.trim() ? t : 'Start a goal: '))
              setTimeout(() => input.current?.focus(), 0)
            }}
          />
        )}
      </div>

      {setupOpen && meta?.tool_catalog && (
        <div className="absolute inset-0 z-30 flex min-h-0 flex-col bg-canvas" data-testid="bot-setup-panel">
          <div className="flex items-center gap-2 border-b border-line-default px-2 py-2 sm:px-4">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => panel(null)}
              aria-label={`Back to the conversation with ${agent.name}`}
              data-testid="setup-panel-back"
              className="-ml-1 shrink-0 px-2"
              leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
            >
              Back
            </Button>
            <AgentAvatar agent={agent} size="sm" />
            <h2 className="min-w-0 truncate text-heading text-primary">Settings · {agent.name}</h2>
          </div>
          <BotSettingsPanel
            agent={agent}
            meta={meta}
            isAdmin={isAdmin}
            onSaved={a => onAgentChanged?.(a)}
            onClose={() => panel(null)}
            fill
            // L-27 B4: the drawer opens on Profile; ?section=<tab> opens another tab (links from the Agents page).
            initialTab={(() => {
              const want = new URLSearchParams(window.location.search).get('section')
              return isBotSettingsTab(want) ? want : 'profile'
            })()}
          />
        </div>
      )}
      {messageMenu && (
        <ContextMenu
          label="Message actions"
          testId="message-action-menu"
          anchor={messageMenu.anchor}
          onClose={() => setMessageMenu(null)}
          items={[
            {
              key: 'reply',
              testId: 'message-action-reply',
              label: 'Reply in thread',
              icon: <MessageSquareReply className="h-4 w-4" />,
              onSelect: () => {
                const { message, summary } = messageMenu
                setMessageMenu(null)
                void lane.openReplyThread(message, summary)
              },
            },
            {
              key: 'copy',
              testId: 'message-action-copy',
              label: 'Copy',
              icon: <Copy className="h-4 w-4" />,
              onSelect: () => {
                const text = messageMenu.message.content ?? ''
                setMessageMenu(null)
                void copyText(text).then(ok => setToast({ tone: ok ? 'verify' : 'alarm', text: ok ? 'Copied message' : 'Could not copy message' }))
              },
            },
            {
              key: 'copy-link',
              testId: 'message-action-copy-link',
              label: 'Copy link',
              icon: <Link2 className="h-4 w-4" />,
              onSelect: () => {
                const id = messageMenu.message.id
                setMessageMenu(null)
                copyMessageLink(id)
              },
            },
          ]}
        />
      )}
      {toast && (
        <div className="pointer-events-none fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-[calc(1rem+env(safe-area-inset-left))] z-[70] sm:bottom-[calc(1rem+env(safe-area-inset-bottom))]">
          <Toast tone={toast.tone} onDismiss={() => setToast(null)}>
            {toast.text}
          </Toast>
        </div>
      )}
      {lane.confirmDialog}
    </section>
  )
}
