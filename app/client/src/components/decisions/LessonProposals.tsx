import { useCallback, useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { api } from '../../lib/api'

/* Weekly lessons review (obj 904921).

   Once a week the server looks back 7 days in each workspace and groups
   repeats of the same mistake (corrections, failed AI reviews, learnings,
   decision pushback, deploy rollbacks). Each repeat is shown here as ONE
   proposed standing rule, one batch per workspace. Accept saves the rule,
   authored as you. Dismiss saves nothing. Nothing is saved without your click.
   Admin API: a non-admin gets a 403 and sees nothing. */

export interface LessonEvidence { source: string; ref: string; card: number | null; excerpt: string }
export interface LessonProposalItem { id: string; rule: string; why: string; evidence: LessonEvidence[] }
export interface LessonBatch { workspace: string; generated_at: string | null; proposals: LessonProposalItem[] }

export function evidenceLine(e: LessonEvidence[]): string {
  const cards = [...new Set(e.map(x => x.card).filter((c): c is number => c != null))]
  const rows = e.map(x => x.ref).slice(0, 6).join(', ')
  return cards.length ? `Cards ${cards.map(c => `#${c}`).join(', ')} · ${rows}` : rows
}

export function LessonProposals({ refreshKey = 0, workspace }: { refreshKey?: number; workspace?: string }) {
  const [batches, setBatches] = useState<LessonBatch[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''
      const r = await api.get<{ batches: LessonBatch[] }>(`/admin/lessons-review/proposals${q}`)
      setBatches(r.batches)
    } catch {
      setBatches([])
    }
  }, [workspace])
  useEffect(() => { void load() }, [load, refreshKey])

  const act = async (ws: string, id: string, what: 'accept' | 'dismiss') => {
    setError(null)
    setBusy(id)
    try {
      await api.post(`/admin/lessons-review/proposals/${encodeURIComponent(ws)}/${encodeURIComponent(id)}/${what}`, {})
      setBatches(prev => (prev ?? [])
        .map(b => (b.workspace === ws ? { ...b, proposals: b.proposals.filter(p => p.id !== id) } : b))
        .filter(b => b.proposals.length > 0))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not go through')
    } finally {
      setBusy(null)
    }
  }

  const shown = (batches ?? []).filter(b => b.proposals.length > 0)
  if (!shown.length) return null
  return (
    <section className="mb-8" aria-labelledby="lesson-proposals-title" data-testid="lesson-proposals">
      <h2 id="lesson-proposals-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <ListChecks className="h-4 w-4 text-tertiary" aria-hidden="true" /> Proposed rules from this week's repeated mistakes
      </h2>
      <p className="pb-2 text-caption text-tertiary">
        Each one is a mistake that came up twice or more in the past 7 days. Accept saves it as a standing rule from you. Dismiss saves nothing.
      </p>
      {error && <p role="alert" className="pb-2 text-xs text-sig-bad-text">{error}</p>}
      {shown.map(b => (
        <div key={b.workspace} data-testid="lesson-batch" data-workspace={b.workspace} className="mb-4">
          <h3 className="pb-1 text-label text-secondary">{b.workspace} · {b.proposals.length} proposed</h3>
          <ul className="divide-y divide-line-default border-y border-line-default">
            {b.proposals.map(p => (
              <li key={p.id} data-testid="lesson-proposal" data-proposal-id={p.id} className="px-1 py-2.5 sm:px-3">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm text-fg-0">{p.rule}</p>
                    <p className="mt-0.5 text-xs text-fg-2">{p.why}</p>
                    <p className="mt-0.5 break-words text-xs text-fg-2">{evidenceLine(p.evidence)}</p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-label">
                    <button type="button" disabled={busy === p.id} className="text-secondary hover:text-primary" onClick={() => void act(b.workspace, p.id, 'accept')}>Accept</button>
                    <button type="button" disabled={busy === p.id} className="text-secondary hover:text-primary" onClick={() => void act(b.workspace, p.id, 'dismiss')}>Dismiss</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  )
}
