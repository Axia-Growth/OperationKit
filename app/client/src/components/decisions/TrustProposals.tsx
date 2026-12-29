import { useCallback, useEffect, useState } from 'react'
import { Handshake } from 'lucide-react'
import { api } from '../../lib/api'

/* Trust proposals (obj 904839, Decision inbox Phase 3/3).

   When you took a bot's recommendation on 8+ asks of one kind in the last 30
   days (90%+ of the time), the server proposes to stop asking you that kind
   of question. Only you see your own proposals, and nothing opens until you
   click Accept. Deploys, money, legal, destructive steps, sends to outside
   people and sign-ins are never proposed. An open gate closes itself the
   moment you flag, undo or reverse one of its answers. Token classes only. */

export interface TrustGateItem {
  id: number
  workspace: string
  agent_slug: string
  category: string
  state: 'ask' | 'proposed' | 'open' | 'tightened'
  streak_count: number
  streak_rate: number | null
  opened_at: string | null
  tightened_at: string | null
  tighten_reason: string | null
  can_accept: boolean
  can_decline: boolean
  can_close: boolean
}

const CATEGORY_WORDS: Record<string, string> = {
  merge_pr: 'merging safe pull requests',
  close_card: 'closing cards',
  data_cleanup: 'cleanup steps',
  run_limits: 'run limits',
  bot_setup: 'bot setup',
  timing: 'timing',
  other: 'other questions',
}
export function categoryWords(c: string): string {
  return CATEGORY_WORDS[c] ?? c.replace(/_/g, ' ')
}

export function streakLine(g: Pick<TrustGateItem, 'streak_count' | 'streak_rate'>): string {
  const pct = g.streak_rate == null ? null : Math.round(g.streak_rate * 100)
  return pct == null ? `${g.streak_count} answers` : `You took the recommendation on ${pct}% of ${g.streak_count} answers in the last 30 days`
}

export function TrustProposals({ refreshKey = 0, workspace }: { refreshKey?: number; workspace?: string }) {
  const [gates, setGates] = useState<TrustGateItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ enabled: boolean; gates: TrustGateItem[] }>('/decisions/trust-gates')
      setGates(r.enabled ? r.gates : [])
    } catch {
      setGates([])
    }
  }, [])
  useEffect(() => { void load() }, [load, refreshKey])

  const act = async (id: number, what: 'accept' | 'decline' | 'close') => {
    setError(null)
    setBusy(id)
    try {
      const r = await api.post<{ gate: TrustGateItem }>(`/decisions/trust-gates/${id}/${what}`, {})
      setGates(prev => (prev ?? []).map(g => (g.id === id ? r.gate : g)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not go through')
    } finally {
      setBusy(null)
    }
  }

  const shown = (gates ?? []).filter(g => (g.state === 'proposed' || g.state === 'open') && (!workspace || g.workspace === workspace))
  if (!shown.length) return null
  return (
    <section className="mb-8" aria-labelledby="trust-proposals-title" data-testid="trust-proposals">
      <h2 id="trust-proposals-title" className="flex items-center gap-1.5 pb-1 text-heading text-primary">
        <Handshake className="h-4 w-4 text-tertiary" aria-hidden="true" /> Stop asking me?
      </h2>
      <p className="pb-2 text-caption text-tertiary">
        You keep taking these bots' recommendations. Accept to let a bot go with its recommendation on that kind of question without asking you. It closes again the moment you flag or undo one.
      </p>
      <ul className="divide-y divide-line-default border-y border-line-default">
        {shown.map(g => (
          <li key={g.id} data-testid="trust-gate" data-gate-id={g.id} data-state={g.state} className="px-1 py-2.5 sm:px-3">
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm text-fg-0">
                  {g.state === 'open' ? 'Not asking you: ' : 'Let '}
                  <span className="font-medium">{g.agent_slug}</span>
                  {g.state === 'open' ? ` goes with its recommendation on ${categoryWords(g.category)}` : ` decide ${categoryWords(g.category)} without asking you?`}
                </p>
                <p className="mt-0.5 text-xs text-fg-2">{streakLine(g)} · {g.workspace}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-label">
                {g.can_accept && (
                  <button type="button" disabled={busy === g.id} className="text-secondary hover:text-primary" onClick={() => void act(g.id, 'accept')}>Accept</button>
                )}
                {g.can_decline && (
                  <button type="button" disabled={busy === g.id} className="text-secondary hover:text-primary" onClick={() => void act(g.id, 'decline')}>Keep asking me</button>
                )}
                {g.can_close && (
                  <button type="button" disabled={busy === g.id} className="text-sig-bad-text hover:underline" onClick={() => void act(g.id, 'close')}>Ask me again</button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
    </section>
  )
}
