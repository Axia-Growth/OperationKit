import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button } from '../ui'
import type { AgentAuditEntry, ChatAgentInfo } from './types'

/* Activity (obj 903028, multiplayer phase 9, spec §6.6): who asked this agent for
   what, who approved, which key or client was used. Reads
   GET /api/agent-chat/agents/:slug/audit (manager, owner or install admin; the
   switch on) newest first, with filters for the person, the event and the dates,
   and "Show older" for the next page. Read-only; the log is append-only. */

const EVENT_LABEL: Record<string, string> = {
  message_sent: 'Message sent',
  thread_started: 'Thread started',
  tool_used: 'Tool used',
  approval_granted: 'Approved',
  approval_denied: 'Turned down',
  member_added: 'Member added',
  member_removed: 'Member removed',
  level_changed: 'Level changed',
  can_approve_changed: 'Approver changed',
  visibility_changed: 'Private / Team changed',
  owner_transferred: 'Owner changed',
  identity_connected: 'Identity connected',
  identity_failed: 'Identity check failed',
  identity_changed: 'Identity changed',
  secret_grant_changed: 'Secret changed',
  policy_changed: 'Approval rule changed',
}

export const eventLabel = (e: string): string => EVENT_LABEL[e] ?? e.replace(/_/g, ' ')

interface Page { entries: AgentAuditEntry[]; next_before_id: number | null; events: string[] }

function who(e: AgentAuditEntry): string {
  const name = e.actor.name ?? (e.actor.kind === 'system' ? 'System' : e.actor.kind === 'agent' ? 'The agent' : 'Someone')
  const via = e.via === 'mcp' ? ' via MCP' : ''
  return e.acting_for ? `${name}${via}, acting for ${e.acting_for.name ?? 'a person'}` : `${name}${via}`
}

function summary(d: Record<string, unknown> | null): string {
  if (!d) return ''
  return Object.entries(d)
    .filter(([, v]) => v !== null && v !== undefined && (typeof v !== 'object' || Array.isArray(v)))
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
    .join(' · ')
}

export function AgentActivitySection({ agent }: { agent: ChatAgentInfo }) {
  const base = `/agent-chat/agents/${encodeURIComponent(agent.slug)}/audit`
  const [entries, setEntries] = useState<AgentAuditEntry[]>([])
  const [events, setEvents] = useState<string[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [event, setEvent] = useState('')
  const [since, setSince] = useState('')
  const [until, setUntil] = useState('')
  const [actor, setActor] = useState('')
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const query = useCallback((before?: number) => {
    const q = new URLSearchParams()
    if (event) q.set('event', event)
    if (since) q.set('since', since)
    if (until) q.set('until', until)
    if (actor) q.set('actor', actor)
    if (before) q.set('before_id', String(before))
    const s = q.toString()
    return s ? `${base}?${s}` : base
  }, [base, event, since, until, actor])

  const load = useCallback(async (before?: number) => {
    setBusy(true)
    setError(null)
    try {
      const r = await api.get<Page>(query(before))
      if (!r || !Array.isArray(r.entries)) return
      setEntries(prev => (before ? [...prev, ...r.entries] : r.entries))
      setNext(r.next_before_id)
      if (!before) setEvents(r.events)
      setMissing(false)
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status === 404) setMissing(true)
      else setError(err instanceof Error ? err.message : 'Could not read the activity.')
    } finally {
      setBusy(false)
    }
  }, [query])

  useEffect(() => { void load() }, [load])

  // People who appear on this page, for the person filter (names only, from the log itself).
  const people = new Map<number, string>()
  for (const e of entries) {
    if (e.actor.user_id !== null && e.actor.name) people.set(e.actor.user_id, e.actor.name)
    if (e.acting_for?.name) people.set(e.acting_for.user_id, e.acting_for.name)
  }

  const id = (k: string) => `agent-activity-${k}-${agent.slug}`
  const input = 'rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0'

  return (
    <section aria-labelledby={id('title')} className="flex flex-col gap-3 border-t border-line pt-4" data-testid="agent-activity">
      <h4 id={id('title')} className="font-display text-sm font-semibold text-fg-0">Activity</h4>
      {missing ? (
        <p className="text-xs text-fg-2">Only a manager or the owner of this agent reads its activity.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-2" data-testid="agent-activity-filters">
            <label className="flex flex-col gap-1 text-xs text-fg-2">
              What
              <select className={input} value={event} onChange={e => setEvent(e.target.value)}>
                <option value="">Everything</option>
                {events.map(ev => <option key={ev} value={ev}>{eventLabel(ev)}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-2">
              Who
              <select className={input} value={actor} onChange={e => setActor(e.target.value)}>
                <option value="">Anyone</option>
                {[...people.entries()].map(([uid, name]) => <option key={uid} value={String(uid)}>{name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-2">
              From
              <input type="date" className={input} value={since} onChange={e => setSince(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-2">
              To
              <input type="date" className={input} value={until} onChange={e => setUntil(e.target.value)} />
            </label>
          </div>
          {error && <Alert tone="alarm">{error}</Alert>}
          {entries.length === 0 && !busy ? (
            <p className="text-xs text-fg-2">Nothing here yet.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="Activity">
              {entries.map(e => (
                <li key={e.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm">
                  <span className="text-fg-0"><strong>{eventLabel(e.event)}</strong> · {who(e)}</span>
                  <span className="text-xs text-fg-2">{e.ts} UTC{e.workspace ? ` · ${e.workspace}` : ''}{summary(e.detail) ? ` · ${summary(e.detail)}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
          {next !== null && (
            <div><Button size="sm" variant="ghost" disabled={busy} onClick={() => { void load(next) }}>Show older</Button></div>
          )}
        </>
      )}
    </section>
  )
}
