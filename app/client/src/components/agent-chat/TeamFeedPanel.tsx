import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, cn } from '../ui'

/* Team feed (obj 903028, multiplayer phase 4, spec §6.1–6.2). A Team agent's
   shared feed: every member's question to it, with who asked (a sender chip),
   and "N replies" that opens the thread the agent answered in. Read only: a
   person asks from the normal composer below, and on a Team agent the server
   opens that question's own thread. Shown only when the agent carries
   `access.visibility === 'team'` (multiplayer switch on). */

export interface TeamSender {
  kind: 'person' | 'agent' | 'outside_agent' | 'system'
  user_id: number | null
  label: string
  via: 'web' | 'mcp' | null
}

export interface TeamFeedMessage {
  id: number
  role: string
  content: string
  thread_id: number | null
  sender: TeamSender
  created_at: string
  reply_thread?: { id: number; replies: number; unread: number } | null
}

export function SenderChip({ sender }: { sender: TeamSender }) {
  const outside = sender.kind === 'outside_agent'
  return (
    <span
      data-testid="sender-chip"
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs',
        sender.kind === 'agent' ? 'bg-[var(--accent-tint)] text-accent-hover' : 'bg-surface-2 text-fg-1',
      )}
    >
      {sender.label}
      {(outside || sender.via === 'mcp') && <span className="rounded bg-surface-0 px-1 text-xs text-fg-2">via MCP</span>}
    </span>
  )
}

function Message({ m }: { m: TeamFeedMessage }) {
  return (
    <div className="flex flex-col gap-1" data-testid="team-feed-message">
      <SenderChip sender={m.sender} />
      <p className="whitespace-pre-wrap break-words text-sm text-fg-0">{m.content}</p>
    </div>
  )
}

export function TeamFeedPanel({ slug }: { slug: string }) {
  const base = `/agent-chat/agents/${encodeURIComponent(slug)}/team`
  const [feed, setFeed] = useState<TeamFeedMessage[] | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const [thread, setThread] = useState<TeamFeedMessage[]>([])
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ messages: TeamFeedMessage[] }>(`${base}/messages`)
      setFeed(Array.isArray(r?.messages) ? r.messages.filter(m => m.role === 'user') : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the team feed.')
    }
  }, [base])

  useEffect(() => {
    void load()
    const t = setInterval(() => { void load() }, 15000)
    return () => clearInterval(t)
  }, [load])

  const openThread = async (id: number) => {
    if (open === id) { setOpen(null); return }
    setOpen(id)
    setThread([])
    try {
      const r = await api.get<{ messages: TeamFeedMessage[] }>(`${base}/threads/${id}`)
      setThread(Array.isArray(r?.messages) ? r.messages : [])
      await api.post(`${base}/threads/${id}/read`, {})
      void load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the thread.')
    }
  }

  return (
    <section className="flex flex-col gap-2 border-b border-line bg-surface-1 px-3 py-3 sm:px-6" aria-label="Team feed" data-testid="team-feed">
      <h3 className="font-display text-sm font-semibold text-fg-0">Team feed</h3>
      {error && <Alert tone="alarm">{error}</Alert>}
      {feed && feed.length === 0 && <p className="text-xs text-fg-2">Nobody has asked this agent anything yet.</p>}
      <ul className="flex flex-col gap-3">
        {(feed ?? []).map(m => (
          <li key={m.id} className="flex flex-col gap-1">
            <Message m={m} />
            {m.reply_thread && (
              <div>
                <Button size="sm" variant="ghost" aria-expanded={open === m.reply_thread.id} onClick={() => { void openThread(m.reply_thread!.id) }}>
                  {m.reply_thread.replies} {m.reply_thread.replies === 1 ? 'reply' : 'replies'}
                  {m.reply_thread.unread > 0 && <span data-testid="team-feed-unread" className="ml-1 rounded-full bg-accent px-1.5 text-xs text-accent-fg">{m.reply_thread.unread} new</span>}
                </Button>
              </div>
            )}
            {m.reply_thread && open === m.reply_thread.id && (
              <div className="ml-4 flex flex-col gap-2 border-l border-line pl-3" data-testid="team-feed-thread">
                {thread.map(t => <Message key={t.id} m={t} />)}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
