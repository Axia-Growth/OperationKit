import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle2, GitPullRequest, TriangleAlert, Undo2 } from 'lucide-react'
import { Button, cn } from '../ui'
import { ago } from '../agent-chat/BotLiveStatus'
import { originalGoal, outcomeLacksEvidence, reviewPrs, reviewWarnings, type LoopDetail } from './loopView'

const PR_STATE_TEXT: Record<string, { text: string; tone: string }> = {
  merged: { text: 'merged', tone: 'text-status-done' },
  open: { text: 'open, not merged', tone: 'text-warning' },
  closed: { text: 'closed, not merged', tone: 'text-danger' },
  unknown: { text: 'merged state not known', tone: 'text-fg-3' },
}

/**
 * The review view (design §9.4): shown above everything else while a loop is in
 * `review`. Left: the goal (and the original one if it changed) and the
 * original request. Right: the owner bot's completion summary, each outcome
 * line with its evidence, the linked cards (done / cancelled, final summary one
 * tap away) and every PR with its merged state as GitHub reported it. Warnings
 * sit above Close loop / Send back. The buttons show only to a person who may
 * close (`viewer.can_close`); the server re-checks every click.
 */
export function LoopReviewPanel({
  detail,
  onClose,
  onSendBack,
  ownerName,
}: {
  detail: LoopDetail
  onClose: () => void
  onSendBack: () => void
  ownerName: string
}) {
  const warnings = reviewWarnings(detail)
  const prs = reviewPrs(detail)
  const original = originalGoal(detail)
  const changed = original !== detail.goal
  const done = detail.cards.filter(c => c.status === 'done')
  const cancelled = detail.cards.filter(c => c.status === 'cancelled')
  const [openCard, setOpenCard] = useState<number | null>(null)
  const canClose = !!detail.viewer?.can_close

  return (
    <section
      aria-labelledby="loop-review-title"
      data-testid="loop-review"
      className="mb-6 rounded-lg border border-status-ai/40 bg-surface-1 p-4 shadow-sm sm:p-5"
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 id="loop-review-title" className="text-base font-semibold text-fg-0">Ready for your review</h2>
        <span className="text-xs text-fg-3">
          {ownerName} marked it complete{detail.completed_at ? ` ${ago(detail.completed_at)}` : ''}
          {detail.sent_back_count > 0 ? ` · sent back ${detail.sent_back_count} time${detail.sent_back_count === 1 ? '' : 's'} before` : ''}
        </span>
      </div>

      <div className="mt-4 grid gap-4 md:grid-cols-2">
        {/* Left: the goal */}
        <div className="min-w-0 space-y-3" data-testid="loop-review-goal">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">The goal</h3>
            <p className="mt-1 whitespace-pre-wrap break-words text-base text-fg-0">{detail.goal}</p>
          </div>
          {changed && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2" data-testid="loop-review-original-goal">
              <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-warning">Original goal</h3>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg-1">{original}</p>
            </div>
          )}
          {detail.origin_excerpt && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">The original request</h3>
              <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-line pl-3 text-sm text-fg-1">{detail.origin_excerpt}</blockquote>
            </div>
          )}
        </div>

        {/* Right: what was done */}
        <div className="min-w-0 space-y-3" data-testid="loop-review-done">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">What was done</h3>
            {detail.completion_summary
              ? <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg-0">{detail.completion_summary}</p>
              : <p className="mt-1 text-sm text-fg-3">No summary given.</p>}
          </div>
          {(detail.completion_outcomes ?? []).length > 0 && (
            <ul className="space-y-2" data-testid="loop-review-outcomes">
              {(detail.completion_outcomes ?? []).map((o, i) => {
                const bare = outcomeLacksEvidence(o)
                return (
                  <li key={i} className={cn('rounded-md border px-3 py-2', bare ? 'border-warning/40 bg-warning/10' : 'border-line bg-surface-2/50')} data-testid="loop-review-outcome">
                    <div className="flex items-start gap-1.5 text-sm text-fg-0">
                      {bare ? <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" /> : <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />}
                      <span className="break-words font-medium">{o.criterion}</span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words pl-5 text-xs text-fg-2">{o.evidence || 'No evidence given.'}</p>
                    {(o.card_ids?.length || o.pr_urls?.length) ? (
                      <div className="mt-1 flex flex-wrap gap-x-2 pl-5 text-xs">
                        {(o.card_ids ?? []).map(id => <Link key={id} to={`/o/${id}`} className="font-mono text-accent hover:underline">#{id}</Link>)}
                        {(o.pr_urls ?? []).map(u => (
                          <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-accent hover:underline">
                            <GitPullRequest className="h-3 w-3" aria-hidden="true" />{u.replace(/^https?:\/\/github\.com\//, '')}
                          </a>
                        ))}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Linked cards</h3>
            <p className="mt-1 text-sm text-fg-1" data-testid="loop-review-card-counts">
              {done.length} done · {cancelled.length} cancelled{detail.hidden_cards > 0 ? ` · ${detail.hidden_cards} you cannot open` : ''}
            </p>
            {[...done, ...cancelled].length > 0 && (
              <ul className="mt-1 space-y-1">
                {[...done, ...cancelled].map(c => (
                  <li key={c.id} className="text-xs">
                    <button
                      type="button"
                      aria-expanded={openCard === c.id}
                      onClick={() => setOpenCard(openCard === c.id ? null : c.id)}
                      className="text-left text-fg-1 hover:text-accent"
                      data-testid="loop-review-card"
                    >
                      <span className="font-mono">#{c.id}</span> {c.title} <span className={c.status === 'cancelled' ? 'text-danger' : 'text-status-done'}>({c.status === 'cancelled' ? 'cancelled' : 'done'})</span>
                    </button>
                    {openCard === c.id && (
                      <div className="mt-1 rounded-md border border-line bg-surface-2/50 px-2 py-1.5">
                        <p className="whitespace-pre-wrap break-words text-fg-1">{c.final_summary || 'No final summary on this card.'}</p>
                        <Link to={`/o/${c.id}`} className="mt-1 inline-block text-accent hover:underline">Open card #{c.id}</Link>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Pull requests</h3>
            {prs.length === 0 ? (
              <p className="mt-1 text-sm text-fg-3">No pull requests.</p>
            ) : (
              <ul className="mt-1 space-y-0.5" data-testid="loop-review-prs">
                {prs.map(p => {
                  const st = PR_STATE_TEXT[p.state]
                  return (
                    <li key={p.url} className="flex flex-wrap items-center gap-x-2 text-xs" data-testid="loop-review-pr" data-pr-state={p.state}>
                      <a href={p.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-accent hover:underline">
                        <GitPullRequest className="h-3 w-3" aria-hidden="true" />{p.label}
                      </a>
                      <span className={st.tone}>{st.text}</span>
                      {p.cardId != null && <Link to={`/o/${p.cardId}`} className="font-mono text-fg-3 hover:text-accent">#{p.cardId}</Link>}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      </div>

      {warnings.length > 0 && (
        <ul className="mt-4 space-y-1 rounded-md border border-warning/40 bg-warning/10 px-3 py-2" data-testid="loop-review-warnings" role="note">
          {warnings.map(w => (
            <li key={w.key} className="flex gap-1.5 text-sm text-fg-0" data-warning={w.key}>
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />{w.text}
            </li>
          ))}
        </ul>
      )}

      {canClose ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" leftIcon={<CheckCircle2 className="h-4 w-4" />} onClick={onClose} data-testid="loop-review-close">Close loop</Button>
          <Button leftIcon={<Undo2 className="h-4 w-4" />} onClick={onSendBack} data-testid="loop-review-send-back">Send back</Button>
        </div>
      ) : (
        <p className="mt-4 text-xs text-fg-3" data-testid="loop-review-no-close">
          Only an admin of this workspace or the person who asked can close or send back this loop, signed in to the app in the browser.
        </p>
      )}
    </section>
  )
}
