import { useCallback, useEffect, useState } from 'react'
import { Flag, ShieldCheck, Undo2 } from 'lucide-react'
import { api } from '../../lib/api'

/* Handled without asking (obj 904838, Decision inbox Phase 2/3).

   Asks a bot raised that never reached Needs you because the workspace's own
   notes already answered them (with the passage quoted), or because the PR was
   safe and merged quietly. Shadow rows say what WOULD have happened; nothing
   was settled for them. The owner can Flag a row ("this should have been
   asked") or Undo it (the ask is raised again as a real decision). A merged
   PR cannot be un-merged here. Token classes only. */

export interface PolicyAuditItem {
  id: number
  ts: string
  workspace: string
  decision_id: number | null
  objective_id: number | null
  action: 'covered_by_context' | 'auto_merge_safe_pr' | 'trust_gate' | 'trial_merge_rule'
  mode: 'live' | 'shadow'
  question: string | null
  citation: string | null
  text: string | null
  outcome: string | null
  pr_number: number | null
  repo: string | null
  owner_name?: string | null
  flagged_by: string | null
  flagged_at: string | null
  reverted_at: string | null
  reverted_by: string | null
  reopened_decision_id: number | null
  can_flag: boolean
  can_undo: boolean
}

export function whatHappened(i: Pick<PolicyAuditItem, 'action' | 'mode' | 'outcome' | 'pr_number'>): string {
  if (i.mode === 'shadow') return i.action === 'auto_merge_safe_pr' ? `Would have merged PR #${i.pr_number ?? '?'} (trial run, nothing merged)` : 'Would have answered from your notes (trial run, still asked)'
  if (i.action === 'covered_by_context') return 'Answered from your notes'
  // obj 904839: settled by a trust gate its owner opened
  if (i.action === 'trust_gate' && i.pr_number == null) return 'Answered by a trust gate you opened'
  // obj 905106: a bot merged its own PR under the workspace's trial merge rule (or was refused)
  if (i.action === 'trial_merge_rule') {
    if (i.outcome === 'merged') return `Merged PR #${i.pr_number ?? '?'} under the trial merge rule (not deployed)`
    if (i.outcome === 'refused') return `Trial merge rule refused PR #${i.pr_number ?? '?'}: nothing merged`
    if (i.outcome === 'waiting') return `Trial merge rule is waiting on checks for PR #${i.pr_number ?? '?'}: nothing merged`
    return `Merging PR #${i.pr_number ?? '?'} under the trial merge rule`
  }
  if (i.outcome === 'merged') return `Merged PR #${i.pr_number ?? '?'} (not deployed)`
  if (i.outcome === 'escalated') return `Not merged: raised to a person`
  return `Merging PR #${i.pr_number ?? '?'}`
}

export function HandledWithoutAsking({ refreshKey = 0, workspace }: { refreshKey?: number; workspace?: string }) {
  const [items, setItems] = useState<PolicyAuditItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)

  const load = useCallback(async () => {
    try {
      const path = workspace ? `/decisions/policy-audit?workspace=${encodeURIComponent(workspace)}` : '/decisions/policy-audit'
      const r = await api.get<{ items: PolicyAuditItem[] }>(path)
      setItems(r.items)
    } catch {
      setItems([])
    }
  }, [workspace])
  useEffect(() => { void load() }, [load, refreshKey])

  const act = async (id: number, what: 'flag' | 'undo') => {
    setError(null)
    setBusy(id)
    try {
      const r = await api.post<{ item: PolicyAuditItem }>(`/decisions/policy-audit/${id}/${what}`, {})
      setItems(prev => (prev ?? []).map(x => (x.id === id ? r.item : x)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not go through')
    } finally {
      setBusy(null)
    }
  }

  if (!items?.length) return null
  return (
    <section className="mb-8" aria-labelledby="handled-without-asking-title" data-testid="handled-without-asking">
      <h2 id="handled-without-asking-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <ShieldCheck className="h-4 w-4 text-tertiary" aria-hidden="true" /> Handled without asking
      </h2>
      <p className="pb-2 text-caption text-tertiary">
        Bots did not ask you these: your notes already had the answer, or the pull request was safe to merge. Flag one that should have been asked, or undo it to be asked now.
      </p>
      <ul className="divide-y divide-line-default border-y border-line-default">
        {items.map(i => (
          <li key={i.id} data-testid="handled-item" data-audit-id={i.id} className="px-1 py-2.5 sm:px-3">
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm text-fg-0">{i.question || '(no question)'}</p>
                <p className="mt-0.5 text-xs text-fg-2" data-testid="handled-what">{whatHappened(i)}</p>
                {i.citation && (
                  <blockquote className="mt-1 border-l-2 border-line-default pl-2 text-xs text-fg-2 break-words" data-testid="handled-citation">
                    {i.citation}
                  </blockquote>
                )}
                <p className="mt-0.5 text-xs text-fg-3">
                  {i.workspace}
                  {i.objective_id != null && <> · <a className="text-secondary hover:text-primary" href={`/o/${i.objective_id}`}>card #{i.objective_id}</a></>}
                  {i.flagged_by && <> · flagged by {i.flagged_by}</>}
                  {i.reverted_by && <> · undone by {i.reverted_by}{i.reopened_decision_id ? `, asked as decision #${i.reopened_decision_id}` : ''}</>}
                </p>
              </div>
              {(i.can_flag || i.can_undo) && (
                <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-label">
                  {i.can_flag && (
                    <button type="button" disabled={busy === i.id} className="inline-flex items-center gap-1 text-secondary hover:text-primary" onClick={() => void act(i.id, 'flag')}>
                      <Flag className="h-3 w-3" aria-hidden="true" /> Flag
                    </button>
                  )}
                  {i.can_undo && (
                    <button type="button" disabled={busy === i.id} className="inline-flex items-center gap-1 text-sig-bad-text hover:underline" onClick={() => void act(i.id, 'undo')}>
                      <Undo2 className="h-3 w-3" aria-hidden="true" /> Undo
                    </button>
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
    </section>
  )
}
