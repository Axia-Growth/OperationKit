import { CardTitleText } from '../CardTitle'
import { useState, type FormEvent, type MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUp, GitPullRequest, Link2, Unlink } from 'lucide-react'
import { isSystemWait, RUN_STOP_SHORT_LABEL, RUNTIME_WAIT_LABEL } from '@operationkit/shared'
import { STATUS_META } from '../design/primitives'
import { CardNumber } from '../CardNumber'
import { Button, Checkbox, FOCUS_RING, Field, IconButton, StatusChip, Textarea, cn } from '../ui'
import { api, ApiError } from '../../lib/api'
import { forgetCardLoops } from './cardLoops'
import { InlineDecisionList } from '../decisions/InlineDecision'
import { CARD_GROUP_TONE, botsHandlingNote, groupedCards, loopDecisionAnchor, parseCardList, type LoopCardView } from './loopView'

function statusLabel(status: string): string {
  const m = (STATUS_META as Record<string, { label: string } | undefined>)[status]
  return m?.label ?? status
}

function PrLinks({ card }: { card: LoopCardView }) {
  const prs = card.prs.length ? card.prs : card.pr_url ? [{ pr_number: card.pr_number ?? 0, pr_url: card.pr_url, repo: null, state: '' }] : []
  if (prs.length === 0) return null
  return (
    <>
      {prs.map(p => p.pr_url && (
        <a
          key={p.pr_url}
          href={p.pr_url}
          target="_blank"
          rel="noopener noreferrer"
          className={cn('inline-flex items-center gap-0.5 hover:underline', p.state === 'merged' ? 'text-sig-ok-text' : 'text-secondary')}
          data-testid="loop-card-pr"
          data-pr-state={p.state || 'unknown'}
        >
          <GitPullRequest className="h-3 w-3" aria-hidden="true" />
          <span className="font-mono">#{p.pr_number || ''}</span>
          {p.state && <span>{p.state === 'merged' ? 'merged' : p.state === 'closed' ? 'closed, not merged' : 'open'}</span>}
        </a>
      ))}
    </>
  )
}

/**
 * The loop's linked cards (design §9.3 item 5), grouped Needs you / Bots handling / Working /
 * Queued / Done / Cancelled, inherited children indented under their parent,
 * each with its number, title, live status and PR state. A person who may act
 * in the workspace gets "Link cards" (§6: card numbers, pasted links, children
 * come along) and an unlink button per card.
 *
 * obj 904932: a decision is shown ONCE on the goal page, in Needs you. A card
 * whose decision is shown there gets a short "Decision waiting" link to it, not
 * a second copy (`decisionsAbove`). A decision the page does not show above
 * (it could not be read there) is still shown, answerable, on the card row, so
 * there is always one place to answer it.
 */

/** Scroll to the decision under Needs you and move focus there (keyboard and screen reader land on it). */
function goToDecision(e: MouseEvent<HTMLAnchorElement>, id: number): void {
  const el = document.getElementById(loopDecisionAnchor(id))
  if (!el) return
  e.preventDefault()
  if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  el.focus({ preventScroll: true })
}

/**
 * What a card row shows for its open decisions: a link per decision shown above
 * in Needs you, and the decision itself for one that is not shown there.
 */
function CardDecisions({ card, decisionsAbove, botName, onChanged }: {
  card: LoopCardView
  decisionsAbove: ReadonlyMap<number, string> | null | undefined
  botName?: (slug: string) => string
  onChanged: () => void
}) {
  const ids = card.group === 'needs_you' ? card.decision_ids ?? [] : []
  if (ids.length === 0) return null
  // The page is still reading its decisions: show nothing yet rather than a copy that would jump away.
  if (decisionsAbove === null) return null
  const above = decisionsAbove ? ids.filter(id => decisionsAbove.has(id)) : []
  const here = decisionsAbove ? ids.filter(id => !decisionsAbove.has(id)) : ids
  return (
    <>
      {above.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          {above.map((id, i) => (
            <a
              key={id}
              href={`#${loopDecisionAnchor(id)}`}
              onClick={e => goToDecision(e, id)}
              title={decisionsAbove?.get(id) || undefined}
              className={cn('inline-flex min-h-6 items-center gap-1 rounded-sm text-caption font-medium text-sig-needs-text hover:underline', FOCUS_RING)}
              data-testid="loop-card-decision-link"
              data-decision-id={id}
            >
              <ArrowUp className="h-3 w-3" aria-hidden="true" />
              {above.length > 1 ? `Decision waiting (${i + 1} of ${above.length})` : 'Decision waiting'}
              <span className="sr-only">: answer it under Needs you above</span>
            </a>
          ))}
        </div>
      )}
      {/* obj 902452: a decision not shown above is shown here, answerable, never just a link. */}
      {here.length > 0 && (
        <InlineDecisionList
          ids={here}
          from={d => (d.agent_slug ? botName?.(d.agent_slug) ?? d.agent_slug : undefined)}
          className="-mx-3 mt-1 border-t border-line-default"
          onAnswered={onChanged}
        />
      )}
    </>
  )
}

export function LoopCardsSection({
  loopId,
  cards,
  hiddenCards,
  canEdit,
  onChanged,
  botName,
  decisionsAbove,
}: {
  loopId: number
  cards: LoopCardView[]
  hiddenCards: number
  canEdit: boolean
  onChanged: () => void
  /** A bot's display name from its slug (who asked a decision). */
  botName?: (slug: string) => string
  /**
   * obj 904932: the decisions the page already shows in full under Needs you
   * (id → question). A card row links to those instead of repeating them.
   * `null` = the page is still reading them. Omitted = nothing is shown above,
   * so each card row shows its own decisions (the behaviour before obj 904932).
   */
  decisionsAbove?: ReadonlyMap<number, string> | null
}) {
  const groups = groupedCards(cards)
  const [linking, setLinking] = useState(false)
  return (
    <section aria-labelledby="loop-cards-title" data-testid="loop-cards">
      <div className="mb-2 flex items-center gap-2">
        <h2 id="loop-cards-title" className="text-caption font-medium uppercase tracking-eyebrow text-secondary">Cards</h2>
        <span className="text-caption tabular-nums text-tertiary">{cards.length + hiddenCards}</span>
        {canEdit && !linking && (
          <Button size="sm" variant="ghost" className="ml-auto" leftIcon={<Link2 className="h-3.5 w-3.5" />} onClick={() => setLinking(true)} data-testid="loop-link-cards-open">
            Link cards
          </Button>
        )}
      </div>
      {linking && <LinkCardsForm loopId={loopId} onLinked={onChanged} onClose={() => setLinking(false)} />}
      {groups.length === 0 && hiddenCards === 0 && (
        <p className="text-body-sm text-tertiary">No cards are linked yet.</p>
      )}
      <div className="space-y-3">
        {groups.map(g => (
          <div key={g.key} data-testid="loop-card-group" data-group={g.key}>
            <h3 className="mb-1 text-label text-secondary">{g.label} <span className="tabular-nums text-tertiary">{g.rows.length}</span></h3>
            <ul className="divide-y divide-line-default rounded-lg border border-line-default bg-raised">
              {g.rows.map(({ card, depth }) => {
                const wait = card.group !== 'needs_you' && isSystemWait(card.runtime_wait) ? card.runtime_wait : null
                // obj 904958: stopped by the runner at a limit: its own words, never "Review".
                const stop = !wait && card.group !== 'needs_you' ? card.run_stop ?? null : null
                return (
                  <li key={card.id} className="flex min-w-0 items-start gap-2 px-3 py-2" style={{ paddingLeft: `${0.75 + depth * 1.25}rem` }} data-testid="loop-card" data-card-id={card.id} data-depth={depth}>
                    <div className="min-w-0 flex-1">
                      <Link to={`/o/${card.id}`} className="block break-words text-body-sm font-medium text-primary [overflow-wrap:anywhere] hover:text-accent-text"><CardTitleText title={card.title} /></Link>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-secondary">
                        <CardNumber id={card.id} />
                        {/* obj 902850: a card that only waits on the system says so, never "Review". */}
                        {wait
                          ? <span data-testid="loop-card-wait" data-wait={wait.state} className="inline-flex" title={wait.reason}><StatusChip tone={wait.state === 'blocked' ? 'bad' : 'warn'} size="sm">{RUNTIME_WAIT_LABEL[wait.state]}</StatusChip></span>
                          : stop
                          ? <span data-testid="loop-card-stop" data-stop={stop.kind} className="inline-flex" title={stop.text}><StatusChip tone="warn" size="sm">{RUN_STOP_SHORT_LABEL[stop.kind]}</StatusChip></span>
                          : <span data-testid="loop-card-status" className="inline-flex"><StatusChip tone={CARD_GROUP_TONE[card.group]} size="sm">{statusLabel(card.status)}</StatusChip></span>}
                        <PrLinks card={card} />
                        {card.inherited_from != null && <span className="text-tertiary">came with #{card.inherited_from}</span>}
                        {botsHandlingNote(card) && <span className="text-tertiary" data-testid="loop-card-bots-handling">{botsHandlingNote(card)}</span>}
                        {wait && <span className="text-tertiary" data-testid="loop-card-wait-reason">{wait.reason}</span>}
                        {stop && <span className="text-tertiary" data-testid="loop-card-stop-reason">{stop.text}</span>}
                      </div>
                      <CardDecisions card={card} decisionsAbove={decisionsAbove} botName={botName} onChanged={onChanged} />
                    </div>
                    {canEdit && <UnlinkButton loopId={loopId} card={card} onChanged={onChanged} />}
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
        {hiddenCards > 0 && (
          <p className="text-caption text-tertiary" data-testid="loop-hidden-cards">{hiddenCards} card{hiddenCards === 1 ? '' : 's'} you cannot open.</p>
        )}
      </div>
    </section>
  )
}

function UnlinkButton({ loopId, card, onChanged }: { loopId: number; card: LoopCardView; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function unlink() {
    setBusy(true)
    setError(null)
    try {
      await api.del(`/loops/${loopId}/cards/${card.id}`)
      forgetCardLoops([card.id])
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not unlink')
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="flex shrink-0 flex-col items-end">
      <IconButton size="sm" label={`Unlink #${card.id} from this loop`} onClick={() => void unlink()} disabled={busy}>
        <Unlink className="h-3.5 w-3.5" />
      </IconButton>
      {error && <span role="alert" className="max-w-[12rem] text-right text-caption text-sig-bad-text">{error}</span>}
    </span>
  )
}

interface LinkResult { linked: number[]; already: number[]; inherited: number[]; skipped_children: Array<{ id: number; loop_id: number }> }

/**
 * "Link cards" for a person (design §6): card numbers (`901075`, `#901075`, or a
 * pasted card link), children come along by default. A card already in another
 * loop is refused with that loop's number; the person may then move it here.
 */
export function LinkCardsForm({ loopId, onLinked, onClose }: { loopId: number; onLinked: () => void; onClose: () => void }) {
  const [text, setText] = useState('')
  const [children, setChildren] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{ card: number; loop: number } | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const parsed = parseCardList(text)

  async function submit(e: FormEvent | null, move = false) {
    e?.preventDefault()
    if (parsed.bad.length) { setError(`Not a card number: ${parsed.bad.join(', ')}`); return }
    if (parsed.ids.length === 0) { setError('Type one or more card numbers, for example #901075.'); return }
    setBusy(true)
    setError(null)
    setConflict(null)
    setResult(null)
    try {
      const r = await api.post<LinkResult>(`/loops/${loopId}/cards`, { card_ids: parsed.ids, include_children: children, ...(move ? { move: true } : {}) })
      forgetCardLoops([...r.linked, ...r.already, ...r.inherited])
      const parts = [`Linked ${r.linked.length} card${r.linked.length === 1 ? '' : 's'}`]
      if (r.inherited.length) parts.push(`${r.inherited.length} child card${r.inherited.length === 1 ? '' : 's'} came along`)
      if (r.already.length) parts.push(`${r.already.length} already here`)
      if (r.skipped_children.length) parts.push(`${r.skipped_children.length} child card${r.skipped_children.length === 1 ? ' is' : 's are'} in another loop and stayed there`)
      setResult(`${parts.join('; ')}.`)
      setText('')
      onLinked()
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { code?: string; card_id?: number; loop_id?: number } | null) : null
      if (body?.code === 'card_in_other_loop' && body.card_id && body.loop_id) setConflict({ card: body.card_id, loop: body.loop_id })
      setError(err instanceof Error ? err.message : 'Could not link the cards')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form noValidate onSubmit={e => void submit(e)} className="mb-3 rounded-lg border border-line-default bg-raised p-3" data-testid="loop-link-cards-form">
      <Field label="Card numbers" hint="For example #901075, 901080 or a pasted card link. Separate them with commas or spaces.">
        <Textarea rows={2} value={text} onChange={e => setText(e.target.value)} placeholder="#901075, #901080" autoFocus data-testid="loop-link-cards-input" />
      </Field>
      <div className="mt-2">
        <Checkbox checked={children} onChange={e => setChildren(e.target.checked)} label="Bring their child cards too" />
      </div>
      {error && (
        <div role="alert" className="mt-2 rounded-md bg-sig-bad-tint px-3 py-2 text-body-sm text-primary">
          {error}
          {conflict && (
            <div className="mt-2">
              <Button type="button" size="sm" onClick={() => void submit(null, true)} disabled={busy} data-testid="loop-link-cards-move">
                Move #{conflict.card} from L-{conflict.loop} to this loop
              </Button>
            </div>
          )}
        </div>
      )}
      {result && <p className="mt-2 text-body-sm text-sig-ok-text">{result}</p>}
      <div className="mt-3 flex gap-2">
        <Button type="submit" size="sm" variant="primary" loading={busy} data-testid="loop-link-cards-submit">Link</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>{result ? 'Done' : 'Cancel'}</Button>
      </div>
    </form>
  )
}
