import { useMemo, useState } from 'react'
import { LoopList, LoopStatusStrip, fallbackBot, type BotLookup } from '../loops/LoopFeed'
import { useLoopFeed, type LoopsSummary } from '../loops/loops-api'
import { stripStatusFilter, type LoopStripKey } from '../loops/loop-view'
import { useAuth } from '../../context/AuthContext'
import type { ChatAgentInfo } from './types'

/* A bot's Loops tab (obj 902222, docs/design/LOOPS.md §9.2): the same entries as
   the org-wide feed, filtered to the loops this bot OWNS and ordered by the bot's
   own last activity (the server sorts by last_bot_activity_at when owner_bot is
   given), with the same status strip counted for this bot only. Below it,
   "Helping on": open loops another bot owns where this one is a helper.
   The Work tab stays: it lists cards, this lists goals. Read-only. */

export function BotLoopsTab({
  agent,
  workspace,
  summary,
  bots,
}: {
  agent: ChatAgentInfo
  /** One workspace slug, or undefined for every workspace the person can see. */
  workspace?: string
  /** This bot's counts (GET /api/loops/summary?owner_bot=<slug>), read once by the page for the tab itself. */
  summary: LoopsSummary | null
  bots?: ChatAgentInfo[]
}) {
  const { user } = useAuth()
  const [strip, setStrip] = useState<LoopStripKey | null>(null)
  const bot: BotLookup = useMemo(() => {
    const map = new Map((bots ?? []).map(b => [b.slug, b]))
    map.set(agent.slug, agent)
    return (slug: string) => map.get(slug) ?? fallbackBot(slug)
  }, [bots, agent])

  const owned = useLoopFeed(useMemo(
    () => ({ workspace, ownerBot: agent.slug, status: stripStatusFilter(strip) }),
    [workspace, agent.slug, strip],
  ))
  const helping = useLoopFeed(useMemo(
    () => ({ workspace, helperBot: agent.slug, status: stripStatusFilter(null) }),
    [workspace, agent.slug],
  ))

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-3 py-4 sm:px-6" data-testid="bot-loops-tab">
      <LoopStatusStrip summary={summary} value={strip} onChange={setStrip} label={`Filter ${agent.name}'s loops by status`} />
      <section aria-labelledby="bot-loops-owned" className="flex flex-col gap-2">
        <h3 id="bot-loops-owned" className="text-xs font-medium uppercase tracking-eyebrow text-fg-2">Owned by {agent.name}</h3>
        <LoopList
          loops={owned.loops}
          loading={owned.loading}
          error={owned.error}
          hasMore={owned.hasMore}
          loadingMore={owned.loadingMore}
          onLoadMore={() => void owned.loadMore()}
          bot={bot}
          viewerId={user?.id}
          order="bot"
          showOwner={false}
          emptyTitle={strip ? 'No loops with this status' : `${agent.name} owns no open loops`}
          emptyText={strip ? undefined : 'When you ask this bot for work, it starts a loop and tracks the work there.'}
        />
      </section>
      {(helping.loops.length > 0 || helping.error) && (
        <section aria-labelledby="bot-loops-helping" className="flex flex-col gap-2" data-testid="bot-loops-helping">
          <h3 id="bot-loops-helping" className="text-xs font-medium uppercase tracking-eyebrow text-fg-2">Helping on</h3>
          <LoopList
            loops={helping.loops}
            loading={helping.loading}
            error={helping.error}
            hasMore={helping.hasMore}
            loadingMore={helping.loadingMore}
            onLoadMore={() => void helping.loadMore()}
            bot={bot}
            viewerId={user?.id}
            order="activity"
            emptyTitle="Not helping on any loop"
          />
        </section>
      )}
    </div>
  )
}
