import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, Users } from 'lucide-react'
import type { DecisionView } from '@operationkit/shared'
import { api } from '../../lib/api'
import { Button } from '../ui'
import { cn } from '../ui/cn'

/* Decision owners (obj 904837, decision inbox phase 1/3).

   "Who owns this call?" A workspace admin maps a decision KIND (money, legal,
   direction, sign-in, destructive, deploy) or CATEGORY to one person, and may
   say "if unanswered after N hours, move it to …". Money, legal, deploy and
   destructive decisions (and deploy / outbound message categories) go to the
   workspace admin unless a row here names them. Behind the install switch
   settings.decision_routing_enabled (off by default; an install admin flips it
   here). Routes only decide WHO is asked: nothing is answered or sent for you.
   Token classes only, so light, dark and Clay all match. */

interface RouteRow {
  id: number
  match_type: 'kind' | 'category'
  match_value: string
  owner_user_id: number
  owner_name: string | null
  escalate_after_hours: number | null
  escalate_to_user_id: number | null
  escalate_to_name: string | null
}

interface OwnersResponse {
  enabled: boolean
  can_toggle: boolean
  workspace: string
  routes: RouteRow[]
  kinds: string[]
  categories: string[]
  floor: { kinds: string[]; categories: string[]; admin_user_id: number | null; admin_name: string | null }
  people: Array<{ id: number; username: string; role: string; workspace_role: string | null }>
}

/** Plain words for a kind or category value. */
export function matchLabel(v: string): string {
  return v.replace(/_/g, ' ')
}

const selectCls = 'min-h-[36px] rounded-md border border-line-default bg-surface-1 px-2 text-body-sm text-primary'

interface Draft {
  match: string // "kind:money"
  owner: string
  hours: string
  to: string
}
const EMPTY: Draft = { match: '', owner: '', hours: '', to: '' }

export function DecisionOwnersPanel({ workspace, onChanged }: { workspace?: string; onChanged?: () => void }) {
  const [data, setData] = useState<OwnersResponse | null>(null)
  const [hidden, setHidden] = useState(false)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!workspace) return
    try {
      setData(await api.get<OwnersResponse>(`/decisions/owner-routes?workspace=${encodeURIComponent(workspace)}`))
      setHidden(false)
    } catch {
      // 403 = not an admin of this workspace: the panel is not for this person.
      setHidden(true)
    }
  }, [workspace])
  useEffect(() => { void load() }, [load])

  if (!workspace || hidden || !data) return null
  const qs = `?workspace=${encodeURIComponent(workspace)}`
  const name = (id: number | null) => data.people.find(p => p.id === id)?.username ?? (id != null ? `user ${id}` : '')

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      await load()
      onChanged?.()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not save')
      return false
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    const [match_type, match_value] = draft.match.split(':')
    const ok = await run(() => api.put(`/decisions/owner-routes${qs}`, {
      match_type,
      match_value,
      owner_user_id: Number(draft.owner),
      escalate_after_hours: draft.hours.trim() ? Number(draft.hours) : null,
      escalate_to_user_id: draft.to ? Number(draft.to) : null,
    }))
    if (ok) setDraft(EMPTY)
  }

  const isFloor = (r: Pick<RouteRow, 'match_type' | 'match_value'>) =>
    (r.match_type === 'kind' ? data.floor.kinds : data.floor.categories).includes(r.match_value)

  return (
    <section className="mb-8" aria-labelledby="decision-owners-title" data-testid="decision-owners">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="decision-owners-body"
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center gap-1.5 pb-1 text-left"
      >
        {open ? <ChevronDown className="h-4 w-4 text-tertiary" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 text-tertiary" aria-hidden="true" />}
        <Users className="h-4 w-4 text-tertiary" aria-hidden="true" />
        <h2 id="decision-owners-title" className="text-heading text-primary">Decision owners</h2>
        <span data-testid="decision-owners-state" className={cn('ml-2 rounded-pill px-2 py-0.5 text-caption', data.enabled ? 'bg-sig-ok-tint text-sig-ok-text' : 'bg-inset text-secondary')}>
          {data.enabled ? 'On' : 'Off'}
        </span>
      </button>
      {open && (
        <div id="decision-owners-body" className="border-t border-line-default pt-2">
          <p className="pb-2 text-caption text-tertiary">
            Who answers which kind of decision in {data.workspace}. Money, legal, deploy and destructive decisions, and
            outgoing messages, go to the workspace admin ({data.floor.admin_name ?? 'none set'}) unless a row below names them.
            Anything without a row stays with the card owner or an admin, as today.
          </p>
          {!data.enabled && (
            <p data-testid="decision-owners-off" className="pb-2 text-body-sm text-secondary">
              Routing is off, so these rows are saved but not used yet.
            </p>
          )}
          {data.can_toggle && (
            <div className="pb-3">
              <Button
                size="sm"
                variant={data.enabled ? 'ghost' : 'primary'}
                disabled={busy}
                data-testid="decision-owners-toggle"
                onClick={() => void run(() => api.put('/decisions/owner-routes/enabled', { enabled: !data.enabled }))}
              >
                {data.enabled ? 'Switch routing off' : 'Switch routing on'}
              </Button>
            </div>
          )}

          {data.routes.length > 0 ? (
            <ul className="divide-y divide-line-default border-y border-line-default" data-testid="decision-owners-list">
              {data.routes.map(r => (
                <li key={r.id} data-testid="decision-owner-route" data-route-id={r.id} className="flex flex-wrap items-center gap-2 px-1 py-2.5 text-body-sm sm:px-3">
                  <span className="min-w-0 flex-1 break-words text-primary">
                    <span className="text-secondary">{r.match_type === 'kind' ? 'Kind' : 'Category'}:</span> {matchLabel(r.match_value)}
                    <ArrowRight aria-label="goes to" className="mx-1 inline h-3 w-3 align-middle text-tertiary" /><span className="font-medium">{r.owner_name ?? name(r.owner_user_id)}</span>
                    {isFloor(r) && <span className="ml-1 text-caption text-tertiary">(delegated from the admin)</span>}
                    {r.escalate_after_hours != null && (
                      <span className="block text-caption text-tertiary">
                        After {r.escalate_after_hours} h unanswered: {r.escalate_to_name ?? data.floor.admin_name ?? 'workspace admin'}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="text-label text-secondary hover:text-primary"
                    onClick={() => setDraft({ match: `${r.match_type}:${r.match_value}`, owner: String(r.owner_user_id), hours: r.escalate_after_hours != null ? String(r.escalate_after_hours) : '', to: r.escalate_to_user_id != null ? String(r.escalate_to_user_id) : '' })}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="text-label text-sig-bad-text hover:underline"
                    disabled={busy}
                    onClick={() => void run(() => api.del(`/decisions/owner-routes${qs}&id=${r.id}`))}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="border-y border-line-default px-1 py-3 text-body-sm text-tertiary sm:px-3">No owners set for this workspace.</p>
          )}

          <div className="mt-3 flex flex-wrap items-end gap-2" data-testid="decision-owner-form">
            <label className="flex flex-col gap-1 text-caption text-secondary">
              Decision
              <select aria-label="Decision kind or category" className={selectCls} value={draft.match} onChange={e => setDraft(d => ({ ...d, match: e.target.value }))}>
                <option value="">Pick one</option>
                <optgroup label="Kind">
                  {data.kinds.map(k => <option key={`kind:${k}`} value={`kind:${k}`}>{matchLabel(k)}</option>)}
                </optgroup>
                <optgroup label="Category">
                  {data.categories.map(c => <option key={`category:${c}`} value={`category:${c}`}>{matchLabel(c)}</option>)}
                </optgroup>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-caption text-secondary">
              Owner
              <select aria-label="Owner" className={selectCls} value={draft.owner} onChange={e => setDraft(d => ({ ...d, owner: e.target.value }))}>
                <option value="">Pick a person</option>
                {data.people.map(p => <option key={p.id} value={p.id}>{p.username}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-caption text-secondary">
              Escalate after (hours)
              <input aria-label="Escalate after hours" inputMode="decimal" className={cn(selectCls, 'w-24')} placeholder="never" value={draft.hours} onChange={e => setDraft(d => ({ ...d, hours: e.target.value }))} />
            </label>
            <label className="flex flex-col gap-1 text-caption text-secondary">
              Escalate to
              <select aria-label="Escalate to" className={selectCls} value={draft.to} onChange={e => setDraft(d => ({ ...d, to: e.target.value }))}>
                <option value="">Workspace admin</option>
                {data.people.map(p => <option key={p.id} value={p.id}>{p.username}</option>)}
              </select>
            </label>
            <Button size="sm" variant="primary" disabled={busy || !draft.match || !draft.owner} onClick={() => void save()}>Save owner</Button>
          </div>
          {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
        </div>
      )}
    </section>
  )
}

/** The owner chip and the Escalated chip on a queued decision (absent while routing is off). */
export function DecisionOwnerChips({ decision, viewerId }: { decision: Pick<DecisionView, 'owner'>; viewerId?: number | null }) {
  const o = decision.owner
  if (!o) return null
  const mine = viewerId != null && o.user_id === viewerId
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <span data-testid="decision-owner-chip" className="rounded-pill bg-inset px-1.5 py-px text-caption text-secondary">
        {mine ? 'Yours' : `Owner: ${o.username ?? 'someone else'}`}
      </span>
      {o.escalated_at && (
        <span data-testid="decision-escalated-chip" className="rounded-pill bg-sig-needs-tint px-1.5 py-px text-caption font-medium text-sig-needs-text">
          Escalated
        </span>
      )}
    </span>
  )
}
