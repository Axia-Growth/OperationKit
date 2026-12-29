import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, cn } from '../ui'
import type { AgentMemberLevel, AgentMembersResponse, AgentTeamPreview, ChatAgentInfo } from './types'

/* Sharing (obj 903028, multiplayer phase 3, spec §6.3–6.4). Private = only the
   owner uses the agent. Team = the people listed here use it, each at a level:
   viewer reads, member asks, manager also manages settings and members.
   Shown only while the install's multiplayer switch is on (the agent then
   carries `access`). Every rule is the server's: this pane only asks
   /api/agent-chat/agents/:slug/members* and shows the answer. */

const LEVEL_LABEL: Record<AgentMemberLevel, string> = { viewer: 'Viewer', member: 'Member', manager: 'Manager' }
const LEVELS: AgentMemberLevel[] = ['viewer', 'member', 'manager']

function valid(r: unknown): AgentMembersResponse | null {
  const v = r as AgentMembersResponse | null
  return v && typeof v === 'object' && (v.visibility === 'private' || v.visibility === 'team') && Array.isArray(v.members) ? v : null
}

const POLICIES = ['any_member', 'owner', 'named'] as const
const POLICY_LABEL: Record<string, string> = {
  any_member: 'Any member',
  owner: 'Only the owner',
  named: 'Only people I tick',
}

export function AgentSharingSection({ agent, onChanged }: { agent: ChatAgentInfo; onChanged?: () => void }) {
  const base = `/agent-chat/agents/${encodeURIComponent(agent.slug)}`
  const [info, setInfo] = useState<AgentMembersResponse | null>(null)
  const [candidates, setCandidates] = useState<Array<{ user_id: number; username: string }>>([])
  const [preview, setPreview] = useState<AgentTeamPreview | null>(null)
  const [invite, setInvite] = useState('')
  const [inviteLevel, setInviteLevel] = useState<AgentMemberLevel>('member')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const canManage = !!info && (info.level === 'owner' || info.level === 'manager' || info.can_administer)

  const load = useCallback(async () => {
    try {
      const r = valid(await api.get<AgentMembersResponse>(`${base}/members`))
      setInfo(r)
      if (r && r.visibility === 'team' && (r.level === 'owner' || r.level === 'manager' || r.can_administer)) {
        const c = await api.get<{ candidates: Array<{ user_id: number; username: string }> }>(`${base}/members/candidates`)
        setCandidates(Array.isArray(c?.candidates) ? c.candidates : [])
      } else {
        setCandidates([])
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load sharing.')
    }
  }, [base])

  useEffect(() => { setInfo(null); setError(null); void load() }, [load])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      const r = valid(await fn())
      if (r) setInfo(r)
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.')
    } finally {
      setBusy(false)
    }
  }

  const askPromote = async () => {
    setError(null)
    try {
      setPreview(await api.get<AgentTeamPreview>(`${base}/visibility/preview`))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load what becomes visible.')
    }
  }

  const id = (k: string) => `agent-sharing-${k}-${agent.slug}`
  const isTeam = info?.visibility === 'team'

  return (
    <section aria-labelledby={id('title')} className="flex flex-col gap-3 border-t border-line pt-4" data-testid="agent-sharing">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={id('title')} className="font-display text-sm font-semibold text-fg-0">Sharing</h4>
        <span data-testid="agent-sharing-badge" className={cn('rounded-full px-2 py-0.5 text-xs', isTeam ? 'bg-[var(--accent-tint)] text-accent-hover' : 'bg-surface-2 text-fg-2')}>
          {!info ? '…' : isTeam ? 'Team' : 'Private'}
        </span>
      </div>
      <p className="text-xs text-fg-2">
        {isTeam
          ? `Shared with ${info!.member_count} ${info!.member_count === 1 ? 'person' : 'people'}. Owner: ${info!.owner_name ?? 'unknown'}. Viewers read, members ask, managers also change settings and members.`
          : `Only ${info?.owner_name ?? 'the owner'} uses this agent.`}
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}

      {info?.can_administer && !isTeam && !preview && (
        <div><Button size="sm" onClick={() => { void askPromote() }} disabled={busy}>Make it a Team agent</Button></div>
      )}
      {preview && !isTeam && (
        <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-0 p-3" role="group" aria-label="Make it a Team agent" data-testid="agent-sharing-promote">
          <p className="text-sm text-fg-0">
            The team will see the past chats with this agent: {preview.messages} {preview.messages === 1 ? 'message' : 'messages'} in {preview.threads} {preview.threads === 1 ? 'thread' : 'threads'}, from {preview.people} {preview.people === 1 ? 'person' : 'people'}.
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => { void run(() => api.put(`${base}/visibility`, { visibility: 'team' })).then(() => setPreview(null)) }} disabled={busy}>Make it Team</Button>
            <Button size="sm" variant="ghost" onClick={() => setPreview(null)} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}

      {isTeam && (
        <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="Members" data-testid="agent-sharing-members">
          <li className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
            <span className="text-fg-0">{info!.owner_name ?? 'Owner'}</span>
            <span className="text-xs text-fg-2">Owner</span>
          </li>
          {info!.members.map(m => (
            <li key={m.user_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="text-fg-0">{m.username ?? `Person ${m.user_id}`}</span>
              <span className="flex items-center gap-2">
                {canManage ? (
                  <select
                    aria-label={`Level for ${m.username ?? m.user_id}`}
                    className="rounded-md border border-line bg-surface-0 px-2 py-1 text-xs"
                    value={m.level}
                    disabled={busy}
                    onChange={e => { void run(() => api.put(`${base}/members/${m.user_id}`, { level: e.target.value })) }}
                  >
                    {LEVELS.map(l => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
                  </select>
                ) : (
                  <span className="text-xs text-fg-2">{LEVEL_LABEL[m.level]}</span>
                )}
                {canManage && info!.approval_policy === 'named' && (
                  <label className="flex items-center gap-1 text-xs text-fg-2">
                    <input type="checkbox" checked={!!m.can_approve} disabled={busy}
                      aria-label={`${m.username ?? m.user_id} can approve`}
                      onChange={e => { void run(() => api.put(`${base}/members/${m.user_id}`, { level: m.level, can_approve: e.target.checked })) }} />
                    Can approve
                  </label>
                )}
                {canManage && (
                  <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove ${m.username ?? m.user_id}`}
                    onClick={() => { void run(() => api.del(`${base}/members/${m.user_id}`)) }}>Remove</Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {isTeam && (
        <label className="flex flex-col gap-1 text-xs text-fg-2" data-testid="agent-sharing-policy">
          Who can approve what the agent proposes (sends, spend, deploys)
          {canManage ? (
            <select className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm" value={info!.approval_policy} disabled={busy}
              onChange={e => { void run(() => api.put(`${base}/approval-policy`, { approval_policy: e.target.value })) }}>
              {POLICIES.map(p => <option key={p} value={p}>{POLICY_LABEL[p]}</option>)}
            </select>
          ) : (
            <span className="text-sm text-fg-0">{POLICY_LABEL[info!.approval_policy] ?? info!.approval_policy}</span>
          )}
        </label>
      )}

      {isTeam && canManage && (
        <div className="flex flex-wrap items-end gap-2" data-testid="agent-sharing-invite">
          <label className="flex flex-col gap-1 text-xs text-fg-2">
            Add a person
            <select className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm" value={invite} onChange={e => setInvite(e.target.value)} disabled={busy}>
              <option value="">{candidates.length ? 'Pick a person' : 'Nobody else shares a workspace with this agent'}</option>
              {candidates.map(c => <option key={c.user_id} value={String(c.user_id)}>{c.username}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-2">
            Level
            <select className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm" value={inviteLevel} onChange={e => setInviteLevel(e.target.value as AgentMemberLevel)} disabled={busy}>
              {LEVELS.map(l => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
            </select>
          </label>
          <Button size="sm" disabled={busy || !invite}
            onClick={() => { const who = invite; setInvite(''); void run(() => api.put(`${base}/members/${who}`, { level: inviteLevel })) }}>Add</Button>
        </div>
      )}

      {isTeam && info?.can_administer && (
        <div>
          <Button size="sm" variant="ghost" disabled={busy}
            onClick={() => { void run(() => api.put(`${base}/visibility`, { visibility: 'private' })) }}>Make it Private again</Button>
          <p className="mt-1 text-xs text-fg-2">Members lose access. Threads others started stay with the people who started them.</p>
        </div>
      )}
    </section>
  )
}
