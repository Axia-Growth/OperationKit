import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from 'react'
import { CornerDownRight, Mic, Pencil, Plus, Square, Target, X } from 'lucide-react'
import { VOICE_INPUT } from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { errText } from '../../lib/format'
import { appendDictation } from '../../lib/voice'
import { useDictation } from '../../hooks/useDictation'
import { Badge, Button, INPUT_CLS, cn } from '../ui'
import { fetchInto, fetchMessages, messagesKey, writeCache } from './chat-cache'
import { mergeThread, newClientMsgId } from './thread-merge'
import type { ThreadResponse } from './types'
import { CardNumber } from '../CardNumber'
import {
  FILE_AND_START_MODE,
  MAX_CHILDREN,
  MAX_CRITERIA,
  normalizeProposal,
  ruleProvenanceLine,
  type OutcomeCardDraft,
  type OutcomeCriterion,
  type OutcomeProposal as Proposal,
  type OutcomeRule,
  type ProposalStatus,
} from '../../../../shared/outcome-intake'

/* Outcome-first intake (obj 901764). A bot proposed how the board will deliver
   an outcome the person stated (propose_outcome). This panel shows that
   breakdown IN the chat: the outcome card, its "done when", its acceptance
   criteria, any child cards and the standing rules that will apply. Every line
   is editable. Nothing is filed until the person presses "Approve and start";
   the server then files the cards through the bot's own create path and starts
   the outcome card. The person never picks skills, tools or folders here.

   obj 902671: the person can also REPLY to a waiting proposal in words ("drop
   part 1 and add a criterion about mobile"). The reply is an ordinary message
   to the same bot in the same chat, sent with this proposal's id and the draft
   as it stands in the fields; the bot revises THIS proposal in place and the
   card reloads, marked "Revised after your reply". A reply is never an
   approval: nothing is filed until Approve and start.

   obj 904926: a CLEAR, specific request is filed and started from the person's
   first message, with no approval click (`start_mode: 'file_and_start'`). The
   same panel then shows the breakdown as information: title, brief, done when,
   criteria, stop conditions and the filed cards with links. Edit opens the same
   fields and saves the change to the filed cards; Stop cancels the cards that
   are still open. A vague request keeps the approval step above, unchanged.

   obj 904929: the person reads what they approve without opening anything.
   "Done when", the acceptance criteria and "Stop and report if" are open by
   default on the outcome card AND on every part; each can still be folded to
   one line (Hide details / Hide part N). Fields grow with their text, so a long
   line is not cut off on a phone, and the Approve row stays at the bottom of
   the chat while the card is on screen. What Approve sends is unchanged. */

export interface OutcomeProposalView {
  id: number
  status: ProposalStatus
  workspace: string
  agent_slug: string
  proposal: Proposal
  card_id: number | null
  child_ids: number[]
  start_note: string | null
  cards: { id: number; title: string; status: string }[]
  rules: OutcomeRule[]
  /** obj 904956: rules whose end date passed. They no longer apply; they are listed apart, not hidden. */
  ended_rules?: OutcomeRule[]
  /** obj 904956: the viewer is a person signed in to the app, so they may renew a rule that ends. */
  can_renew?: boolean
  can_edit: boolean
  /** obj 902671: the chat lane the proposal lives in (null = the main conversation). */
  thread_id?: number | null
  /** obj 902671: set once the bot revised it after a reply: how often, and its one line on what changed. */
  revised?: { at: string; count: number; note: string | null } | null
  /** obj 902671: the person may reply to it (pending, in their signed-in browser). */
  can_reply?: boolean
  /** obj 904926: `'file_and_start'` = filed and started from the first message, with no approval click. */
  start_mode?: string | null
  /** obj 904926: the person edited the filed cards from this panel: when, and how often. */
  edited?: { at: string; count: number } | null
  /** obj 904926: the person pressed Stop on this panel. */
  stopped?: { at: string } | null
  /** obj 904926: the filed cards can still be changed from here (some card is open, not stopped, signed-in browser). */
  can_change_filed?: boolean
  /** obj 904926: some filed card is still open, so Stop has something to cancel. */
  can_stop?: boolean
}

/* obj 902671: a bot's revise_proposed_outcome call lands in the chat as a tool
   line, not a second card. That line tells the card with the same id to reload. */
const revisedListeners = new Map<number, Set<() => void>>()
function onProposalRevised(id: number, fn: () => void): () => void {
  const set = revisedListeners.get(id) ?? new Set()
  set.add(fn)
  revisedListeners.set(id, set)
  return () => { set.delete(fn) }
}
export function announceProposalRevised(id: number) {
  for (const fn of revisedListeners.get(id) ?? []) fn()
}
/** Rendered by a "revised the proposed work" tool line: makes the proposal card it points at reload. */
export function ProposalRevisedSignal({ id }: { id: number }) {
  useEffect(() => { announceProposalRevised(id) }, [id])
  return null
}

const STATUS: Record<ProposalStatus, { label: string; tone: 'amber' | 'verify' | 'neutral' | 'info' }> = {
  pending: { label: 'Waiting for your approval', tone: 'amber' },
  approving: { label: 'Filing…', tone: 'info' },
  approved: { label: 'Approved', tone: 'verify' },
  discarded: { label: 'Discarded', tone: 'neutral' },
}

/** A fresh row. The id only keys the React row; the server re-derives criterion ids. */
const blankCriterion = (): OutcomeCriterion => ({ id: `new-${Math.random().toString(36).slice(2, 10)}`, criterion: '', type: 'functional', method: 'doc' })
const countCriteria = (list: OutcomeCriterion[]): string => {
  const n = list.filter(x => x.criterion.trim()).length
  return `${n} ${n === 1 ? 'criterion' : 'criteria'}`
}
/** The folded one-liner for a card: what "done" is, and how much is behind the fold. */
const foldedSummary = (c: OutcomeCardDraft): string => {
  const stops = c.stop_conditions.filter(x => x.trim()).length
  return `Done when: ${c.done_when || '—'} · ${countCriteria(c.criteria)}${stops ? ` · ${stops} stop ${stops === 1 ? 'condition' : 'conditions'}` : ''}`
}
const blankCard = (): OutcomeCardDraft => ({ title: '', brief: '', done_when: '', criteria: [blankCriterion()], stop_conditions: [] })

/** Loads one proposal by id. */
export function useOutcomeProposal(id: number) {
  const [view, setView] = useState<OutcomeProposalView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      setView(await api.get<OutcomeProposalView>(`/agent-chat/outcome-proposals/${id}`))
      setError(null)
    } catch (e) {
      setError(errText(e))
    }
  }, [id])
  useEffect(() => { void load() }, [load])
  // obj 902671: the bot revised this proposal in place; show the new content.
  useEffect(() => onProposalRevised(id, () => { void load() }), [id, load])
  return { view, setView, error, reload: load }
}

/** A proposal rendered inside the bot chat: loads it by id. */
export function ChatOutcomeProposal({ id }: { id: number }) {
  const { view, setView, error, reload } = useOutcomeProposal(id)
  if (error && !view) return <p role="alert" className="text-sm text-danger">Could not load the proposed work: {error}</p>
  if (!view) return <p className="text-sm text-fg-3">Loading the proposed work…</p>
  return <OutcomeProposalPanel view={view} onChange={setView} onReload={reload} />
}

/**
 * obj 904929: a text field that is as tall as its text, so the whole line can be
 * read on a narrow screen instead of being cut off at the field's edge.
 * `singleLine` keeps a one-line value one line: Enter adds nothing.
 */
function GrowingField({
  value,
  onValue,
  singleLine = false,
  className,
  ...rest
}: {
  value: string
  onValue: (v: string) => void
  singleLine?: boolean
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const fit = useCallback(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    // +2: the 1px borders, which scrollHeight leaves out (the field is border-box).
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + 2}px`
  }, [])
  useLayoutEffect(fit, [fit, value])
  // The text re-wraps when the field gets narrower or wider (a rotated phone, a part opened) or the web font arrives.
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      fit()
    })
    ro.observe(el)
    void document.fonts?.ready.then(fit)
    return () => ro.disconnect()
  }, [fit])
  return (
    <textarea
      ref={ref}
      rows={singleLine ? 1 : 2}
      className={cn(INPUT_CLS, 'resize-none overflow-hidden py-1.5 leading-snug', className)}
      value={value}
      onChange={e => onValue(singleLine ? e.target.value.replace(/[\r\n]+/g, ' ') : e.target.value)}
      {...rest}
    />
  )
}

function CriteriaEditor({
  criteria,
  onChange,
  editable,
  label,
}: {
  criteria: OutcomeCriterion[]
  onChange: (c: OutcomeCriterion[]) => void
  editable: boolean
  label: string
}) {
  if (!editable) {
    return (
      <ul className="list-disc space-y-0.5 pl-5 text-sm text-fg-1">
        {criteria.map(c => <li key={c.id}>{c.criterion}</li>)}
      </ul>
    )
  }
  return (
    <div className="space-y-1.5">
      {criteria.map((c, i) => (
        <div key={c.id} className="flex items-start gap-1.5">
          <GrowingField
            singleLine
            aria-label={`${label} criterion ${i + 1}`}
            className="min-h-8"
            value={c.criterion}
            placeholder="One thing a reviewer can check"
            onValue={v => onChange(criteria.map((x, j) => (j === i ? { ...x, criterion: v } : x)))}
          />
          <button
            type="button"
            aria-label={`Remove ${label} criterion ${i + 1}`}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-2 hover:bg-surface-3 hover:text-fg-0"
            onClick={() => onChange(criteria.filter((_, j) => j !== i))}
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      {criteria.length < MAX_CRITERIA && (
        <Button variant="ghost" size="xs" leftIcon={<Plus className="h-3.5 w-3.5" />} onClick={() => onChange([...criteria, blankCriterion()])}>
          Add a criterion
        </Button>
      )}
    </div>
  )
}

function CardEditor({
  card,
  onChange,
  editable,
  label,
  foldable = false,
}: {
  card: OutcomeCardDraft
  onChange: (c: OutcomeCardDraft) => void
  editable: boolean
  /** "Outcome card" or "Part 2": used for accessible names. */
  label: string
  /** Give "Done when", the criteria and the stop conditions their own Hide / Show (a part folds as a whole instead). */
  foldable?: boolean
}) {
  const set = <K extends keyof OutcomeCardDraft>(k: K, v: OutcomeCardDraft[K]) => onChange({ ...card, [k]: v })
  // obj 904929: open by default, so the person sees what they approve; they can still fold it.
  const [detailsOpen, setDetailsOpen] = useState(true)
  const detailsId = useId()
  const showDetails = !foldable || detailsOpen
  return (
    <div className="space-y-2">
      {editable ? (
        <GrowingField singleLine aria-label={`${label} title`} className="min-h-9 font-medium" value={card.title} placeholder="What the result is" onValue={v => set('title', v)} />
      ) : (
        <p className="font-medium text-fg-0">{card.title}</p>
      )}
      {editable ? (
        <GrowingField aria-label={`${label} brief`} className="min-h-[72px] py-2 leading-relaxed" value={card.brief} placeholder="What to do, where, and why" onValue={v => set('brief', v)} />
      ) : (
        <p className="whitespace-pre-wrap text-sm text-fg-1">{card.brief}</p>
      )}
      {foldable && (
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 text-xs text-fg-2" data-testid="outcome-card-folded">{detailsOpen ? '' : foldedSummary(card)}</p>
          <Button variant="ghost" size="xs" className="shrink-0" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen(o => !o)}>
            {detailsOpen ? 'Hide details' : 'Show details'}
          </Button>
        </div>
      )}
      {showDetails && (
        <div id={detailsId} className="space-y-2" data-testid="card-details">
          <div data-section="done-when">
            <p className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-2">Done when</p>
            {editable ? (
              <GrowingField singleLine aria-label={`${label} done when`} className="min-h-8" value={card.done_when} placeholder="One checkable statement" onValue={v => set('done_when', v)} />
            ) : (
              <p className="text-sm text-fg-0">{card.done_when}</p>
            )}
          </div>
          <div data-section="criteria">
            <p className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-2">Acceptance criteria (an independent reviewer checks these)</p>
            <CriteriaEditor criteria={card.criteria} onChange={c => set('criteria', c)} editable={editable} label={label} />
          </div>
          {(editable || card.stop_conditions.length > 0) && (
            <div data-section="stop-conditions">
              <p className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-2">Stop and report if</p>
              {editable ? (
                <GrowingField
                  aria-label={`${label} stop conditions`}
                  className="py-2"
                  value={card.stop_conditions.join('\n')}
                  placeholder="One per line (optional)"
                  onValue={v => set('stop_conditions', v.split('\n'))}
                />
              ) : (
                <ul className="list-disc pl-5 text-sm text-fg-1">{card.stop_conditions.map(s => <li key={s}>{s}</li>)}</ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** How long after a reply is sent the chat is re-read, so the reply and the working bot show while the turn runs. */
const REPLY_ECHO_MS = 500

/**
 * obj 902671: reply to this proposal in words. The reply goes to the same bot in
 * the same chat as a normal message, with the proposal's id and the draft as it
 * stands in the fields, so the bot revises THIS proposal. It never approves.
 */
function ProposalReply({
  view,
  draft,
  dirty,
  onClose,
  onSent,
}: {
  view: OutcomeProposalView
  /** The proposal as the fields show it now (the person's hand edits included). */
  draft: Proposal
  dirty: boolean
  onClose: () => void
  onSent: () => void
}) {
  const [text, setText] = useState('')
  const [voice, setVoice] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { box.current?.focus() }, [])
  useEffect(() => { if (!text) setVoice(false) }, [text])
  // Dictated words go INTO the box for editing, as in the chat composer; nothing is sent by voice alone.
  const dictation = useDictation(words => {
    setText(cur => appendDictation(cur, words))
    setVoice(true)
  })

  const send = async () => {
    const msg = text.trim()
    if (!msg || sending) return
    if (dictation.listening) dictation.stop()
    setSending(true)
    setError(null)
    const lane = view.thread_id ?? null
    const key = messagesKey(view.agent_slug, lane)
    // Show the reply and the working bot in the chat while the turn runs.
    const echo = setTimeout(() => { void fetchInto(key, () => fetchMessages(view.agent_slug, lane)).catch(() => { /* the answer below still lands */ }) }, REPLY_ECHO_MS)
    try {
      const r = await api.post<ThreadResponse>(
        `/agent-chat/agents/${encodeURIComponent(view.agent_slug)}/messages`,
        {
          text: msg,
          client_msg_id: newClientMsgId(),
          ...(lane !== null ? { thread_id: lane } : {}),
          ...(voice ? { input: VOICE_INPUT } : {}),
          // Hand edits not saved yet travel with the reply, so the bot revises what the person sees.
          proposal_reply: { id: view.id, ...(dirty ? { proposal: draft } : {}) },
        },
        { timeoutMs: 240_000 },
      )
      writeCache<ThreadResponse>(key, t => mergeThread(t ?? null, r))
      setText('')
      onSent()
    } catch (e) {
      setError(errText(e))
    } finally {
      clearTimeout(echo)
      setSending(false)
    }
  }

  return (
    <div className="space-y-2 border-t border-line-soft px-3.5 py-2.5" data-testid="outcome-proposal-reply">
      <label htmlFor={`proposal-reply-${view.id}`} className="block text-xs font-semibold uppercase tracking-eyebrow text-fg-2">
        Reply to this proposed work
      </label>
      <div className="flex items-end gap-1.5">
        <textarea
          id={`proposal-reply-${view.id}`}
          ref={box}
          rows={2}
          className={cn(INPUT_CLS, 'min-h-[56px] resize-y py-2 leading-relaxed')}
          value={text}
          disabled={sending}
          placeholder='Say what to change, e.g. "drop part 1 and add a criterion about mobile"'
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send()
            }
          }}
        />
        {dictation.supported && (
          <button
            type="button"
            aria-label={dictation.listening ? 'Stop dictation' : 'Dictate your reply'}
            aria-pressed={dictation.listening}
            disabled={sending}
            onClick={() => dictation.toggle()}
            className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-md text-fg-2 hover:bg-surface-3 hover:text-fg-0', dictation.listening && 'text-danger')}
          >
            <Mic aria-hidden="true" className={cn('h-4 w-4', dictation.listening && 'animate-pulse')} />
          </button>
        )}
      </div>
      {dictation.listening && <p className="text-xs text-fg-2" role="status">Listening{dictation.interim ? `: ${dictation.interim}` : '. Speak, then tap the mic to stop.'}</p>}
      {!dictation.listening && dictation.error && <p role="alert" className="text-xs text-danger">{dictation.error}</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" loading={sending} disabled={!text.trim()} onClick={() => void send()}>
          Send reply
        </Button>
        <Button variant="ghost" size="sm" disabled={sending} onClick={onClose}>
          Cancel
        </Button>
        <span className="text-xs text-fg-3">
          {sending ? 'Sent. The agent is revising this proposal…' : 'The agent edits this same proposal. A reply never approves it.'}
        </span>
      </div>
    </div>
  )
}

/**
 * The breakdown, editable while it waits for the person. `onChange` receives
 * the server's view after every save / approve / discard.
 */
export function OutcomeProposalPanel({
  view,
  onChange,
  onReload,
}: {
  view: OutcomeProposalView
  onChange: (v: OutcomeProposalView) => void
  /** Re-read the proposal from the server (after a reply the bot may have revised it). */
  onReload?: () => void | Promise<void>
}) {
  const [draft, setDraft] = useState<Proposal>(view.proposal)
  const [busy, setBusy] = useState<'approve' | 'save' | 'discard' | 'change' | 'stop' | null>(null)
  // obj 904926: a filed-and-started breakdown is shown as information until the person presses Edit.
  const [changing, setChanging] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [duplicate, setDuplicate] = useState<{ id: number; title: string } | null>(null)
  const [replying, setReplying] = useState(false)
  const [renewing, setRenewing] = useState<number | null>(null)
  const endedRules = view.ended_rules ?? []
  /* obj 904956: a person renews a rule a bot or the system wrote. The server refuses anyone else. */
  const renew = async (ruleId: number) => {
    setRenewing(ruleId)
    setError(null)
    try {
      await api.post(`/agent-chat/outcome-rules/${ruleId}/renew`)
      await onReload?.()
    } catch (e) {
      setError(errText(e))
    } finally {
      setRenewing(null)
    }
  }
  const renewButton = (r: OutcomeRule) => view.can_renew && r.ends_at
    ? <Button variant="ghost" size="sm" loading={renewing === r.id} disabled={renewing !== null && renewing !== r.id} onClick={() => renew(r.id)} aria-label={`Renew rule: ${r.text}`}>Renew</Button>
    : null
  useEffect(() => { setDraft(view.proposal) }, [view.proposal])
  // obj 904929: every part starts OPEN, so its done-bar, criteria and stop conditions are read before approval.
  // A part the person hides folds to one line; a new part opens to be filled in.
  const [closedParts, setClosedParts] = useState<Set<number>>(new Set())
  const togglePart = (i: number) => setClosedParts(prev => {
    const next = new Set(prev)
    if (next.has(i)) next.delete(i)
    else next.add(i)
    return next
  })

  // A waiting proposal: every line and the structure (parts, standing rules) can change.
  const waiting = view.status === 'pending' && view.can_edit
  // obj 904926: filed and started with no click. Its lines can still change (Edit); its parts and rules cannot.
  const filed = view.status === 'approved' && view.start_mode === FILE_AND_START_MODE
  const canChangeFiled = filed && view.can_change_filed === true
  const canStop = filed && view.can_stop === true
  const editable = waiting || (canChangeFiled && changing)
  const openCards = view.cards.filter(c => c.status === 'planning' || c.status === 'queue' || c.status === 'working')
  // obj 902671: only a waiting proposal can be replied to; an approved or discarded one shows no Reply.
  const canReply = view.status === 'pending' && view.can_reply === true
  // The same checks the server runs, so the gaps show before the click.
  const check = useMemo(() => normalizeProposal(draft), [draft])
  const gaps = check.ok ? [] : check.errors
  const dirty = JSON.stringify(draft) !== JSON.stringify(view.proposal)
  // The outcome card is first. Still in planning or queue = filed, but nothing started it yet (the start note says why).
  const notStarted = filed && !!view.cards[0] && (view.cards[0].status === 'planning' || view.cards[0].status === 'queue')
  const heading = !filed ? 'Proposed work' : view.stopped ? 'Work stopped' : notStarted ? 'Work filed' : 'Work started'
  // The note written at filing time ("did not start yet: …") is out of date once the card has been started some other way.
  const startNote = filed && !notStarted && /did not start yet/.test(view.start_note ?? '') ? null : view.start_note
  const st = filed
    ? view.stopped
      ? { label: 'Stopped', tone: 'neutral' as const }
      : notStarted
        ? { label: 'Filed, not started yet', tone: 'amber' as const }
        : { label: 'Filed and started', tone: 'verify' as const }
    : STATUS[view.status]

  /** obj 904926: save the edited breakdown to the cards that were already filed, or stop them. */
  const runFiled = async (kind: 'change' | 'stop') => {
    setBusy(kind)
    setError(null)
    try {
      const path = `/agent-chat/outcome-proposals/${view.id}`
      const next = kind === 'change'
        ? await api.put<OutcomeProposalView>(`${path}/filed`, { proposal: check.proposal })
        : await api.post<OutcomeProposalView & { failed?: { id: number; reason: string }[] }>(`${path}/stop`, {}, { timeoutMs: 120_000 })
      setChanging(false)
      setConfirmStop(false)
      onChange(next)
      const failed = kind === 'stop' ? (next as { failed?: { id: number; reason: string }[] }).failed ?? [] : []
      if (failed.length > 0) setError(`Could not stop ${failed.map(f => `#${f.id} (${f.reason})`).join('; ')}. Press Stop again, or cancel it on the card.`)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
    }
  }
  const skip = new Set(draft.skip_rule_ids)

  const run = async (kind: 'approve' | 'save' | 'discard', fileAnyway = false) => {
    setBusy(kind)
    setError(null)
    if (kind !== 'approve' || !fileAnyway) setDuplicate(null)
    try {
      const path = `/agent-chat/outcome-proposals/${view.id}`
      const next = kind === 'save'
        ? await api.put<OutcomeProposalView>(path, { proposal: check.proposal })
        : kind === 'discard'
          ? await api.post<OutcomeProposalView>(`${path}/discard`)
          : await api.post<OutcomeProposalView>(`${path}/approve`, { proposal: check.proposal, ...(fileAnyway ? { file_anyway: true } : {}) }, { timeoutMs: 120_000 })
      setDuplicate(null)
      onChange(next)
    } catch (e) {
      const body = e instanceof ApiError ? (e.body as { code?: string; duplicate?: { id: number; title: string } } | undefined) : undefined
      if (body?.code === 'duplicate' && body.duplicate) setDuplicate(body.duplicate)
      setError(errText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section
      aria-label={heading}
      data-testid="outcome-proposal"
      data-status={view.status}
      data-start-mode={filed ? FILE_AND_START_MODE : 'approval'}
      className={cn('max-w-[640px] rounded-lg border bg-surface-2', view.status === 'pending' ? 'border-line-strong' : 'border-line-soft')}
    >
      <header className="flex items-center justify-between gap-2 border-b border-line-soft px-3.5 py-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-1">
          <Target aria-hidden="true" className="h-3.5 w-3.5" />
          {heading}
        </span>
        <span className="flex flex-wrap items-center justify-end gap-1.5">
          {view.revised && <span data-testid="outcome-proposal-revised"><Badge tone="info">Revised after your reply</Badge></span>}
          {filed && view.edited && <span data-testid="outcome-proposal-edited"><Badge tone="info">Edited by you</Badge></span>}
          <Badge tone={st.tone}>{st.label}</Badge>
        </span>
      </header>
      {view.revised?.note && (
        <p className="flex items-start gap-1.5 border-b border-line-soft bg-surface-1 px-3.5 py-1.5 text-xs text-fg-1" data-testid="outcome-proposal-revised-note">
          <CornerDownRight aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" />
          <span><span className="font-medium">What changed:</span> {view.revised.note}{view.revised.count > 1 ? ` (revision ${view.revised.count})` : ''}</span>
        </p>
      )}

      {filed && (
        <p className="border-b border-line-soft bg-surface-1 px-3.5 py-1.5 text-xs text-fg-1" data-testid="outcome-proposal-filed-note">
          {view.stopped
            ? 'You stopped this work. Its open cards were cancelled.'
            : 'Your request was clear, so this was filed without an approval step. This is what was filed.'}
        </p>
      )}

      <div className="space-y-4 px-3.5 py-3 text-base">
        <div>
          <p className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-2">Your outcome</p>
          <blockquote className="border-l-2 border-line-strong pl-3 text-sm italic text-fg-1">{draft.outcome}</blockquote>
        </div>

        <CardEditor card={draft.card} editable={editable} label="Outcome card" foldable onChange={card => setDraft({ ...draft, card })} />

        {(draft.children.length > 0 || waiting) && (
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-eyebrow text-fg-2">
              {draft.children.length > 1 ? `Split into ${draft.children.length} parts that run in parallel` : draft.children.length === 1 ? 'One part under the outcome card' : 'One card, no split'}
            </p>
            {draft.children.map((c, i) => {
              const open = !closedParts.has(i)
              return (
                <div key={i} className="rounded-md border border-line-soft bg-surface-1 p-3" data-testid={`outcome-part-${i + 1}`}>
                  <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-fg-2">Part {i + 1}</p>
                      {!open && (
                        <>
                          <p className="truncate text-sm font-medium text-fg-0">{c.title || 'Untitled part'}</p>
                          <p className="text-xs text-fg-2">{foldedSummary(c)}</p>
                        </>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <Button variant="ghost" size="xs" aria-expanded={open} onClick={() => togglePart(i)}>
                        {open ? `Hide part ${i + 1}` : editable ? `Edit part ${i + 1}` : `Show part ${i + 1}`}
                      </Button>
                      {waiting && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setDraft({ ...draft, children: draft.children.filter((_, j) => j !== i) })
                            // The parts after the removed one move up a place; their folded state moves with them.
                            setClosedParts(prev => new Set([...prev].filter(j => j !== i).map(j => (j > i ? j - 1 : j))))
                          }}
                        >
                          Remove part {i + 1}
                        </Button>
                      )}
                    </div>
                  </div>
                  {open && (
                    <div className="mt-2">
                      <CardEditor
                        card={c}
                        editable={editable}
                        label={`Part ${i + 1}`}
                        onChange={card => setDraft({ ...draft, children: draft.children.map((x, j) => (j === i ? card : x)) })}
                      />
                    </div>
                  )}
                </div>
              )
            })}
            {waiting && draft.children.length < MAX_CHILDREN && (
              <Button variant="ghost" size="xs" leftIcon={<Plus className="h-3.5 w-3.5" />} onClick={() => {
                setDraft({ ...draft, children: [...draft.children, blankCard()] })
              }}>
                Add a part
              </Button>
            )}
          </div>
        )}

        {/* Suggestions are a choice made at approval; once approved, the saved ones are listed above as rules. */}
        {(view.rules.length > 0 || endedRules.length > 0 || (view.status === 'pending' && draft.suggested_rules.length > 0)) && (
          <div className="space-y-1.5">
            <p className="text-xs font-semibold uppercase tracking-eyebrow text-fg-2">Standing rules for {view.workspace}</p>
            {view.rules.map(r => (
              <label key={r.id} className="flex items-start gap-2 text-sm text-fg-1">
                <input
                  type="checkbox"
                  className="mt-1"
                  disabled={!waiting}
                  checked={!skip.has(r.id)}
                  onChange={e => setDraft({ ...draft, skip_rule_ids: e.target.checked ? draft.skip_rule_ids.filter(x => x !== r.id) : [...draft.skip_rule_ids, r.id] })}
                />
                <span>
                  {r.text} <span className="text-xs text-fg-3">({r.applies_to === 'pr' ? 'every pull request' : 'every card'}) — apply to these cards</span>
                  <span className="block text-xs text-fg-3">{ruleProvenanceLine(r)}</span>
                </span>
                {renewButton(r)}
              </label>
            ))}
            {endedRules.length > 0 && (
              <div className="space-y-1" data-testid="outcome-ended-rules">
                <p className="text-xs font-semibold text-fg-2">Ended rules (no longer applied)</p>
                {endedRules.map(r => (
                  <div key={r.id} className="flex items-start gap-2 text-sm text-fg-2">
                    <span>
                      {r.text}
                      <span className="block text-xs text-fg-3">{ruleProvenanceLine(r)}</span>
                    </span>
                    {renewButton(r)}
                  </div>
                ))}
              </div>
            )}
            {view.status === 'pending' && draft.suggested_rules.map((r, i) => {
              const setRule = (patch: Partial<typeof r>) =>
                setDraft({ ...draft, suggested_rules: draft.suggested_rules.map((x, j) => (j === i ? { ...x, ...patch } : x)) })
              return (
                <div key={r.text} className="space-y-1">
                  <label className="flex items-start gap-2 text-sm text-fg-1">
                    <input
                      type="checkbox"
                      className="mt-1"
                      disabled={!waiting}
                      checked={r.save}
                      onChange={e => setRule({ save: e.target.checked })}
                    />
                    <span>
                      {r.text} <span className="text-xs text-fg-3">— save as a standing rule for {r.applies_to === 'pr' ? 'every pull request' : 'every card'} in {view.workspace}</span>
                    </span>
                  </label>
                  {/* obj 902361: a new rule says WHY, so it is applied with judgement later; revisit is optional. */}
                  {r.save && (
                    <div className="space-y-1 pl-6">
                      <input
                        aria-label={`Why rule ${i + 1}`}
                        className={cn(INPUT_CLS, 'h-8')}
                        disabled={!waiting}
                        required
                        value={r.why ?? ''}
                        placeholder="Why should every card follow this? (required)"
                        onChange={e => setRule({ why: e.target.value })}
                      />
                      <input
                        aria-label={`Revisit rule ${i + 1}`}
                        className={cn(INPUT_CLS, 'h-8')}
                        disabled={!waiting}
                        value={r.revisit ?? ''}
                        placeholder="Revisit on a date (YYYY-MM-DD) or when… (optional)"
                        onChange={e => setRule({ revisit: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {view.status === 'approved' && (
          <div className="space-y-1.5" data-testid="outcome-proposal-filed">
            {view.cards.map(c => (
              <a key={c.id} href={`/o/${c.id}`} className="flex items-baseline gap-1.5 text-sm text-fg-0 hover:text-accent-hover">
                <CardNumber id={c.id} className="text-fg-2" />
                <span className="min-w-0 truncate">{c.title}</span>
                <span className="text-xs text-fg-3">{c.status}</span>
              </a>
            ))}
            {startNote && <p className="text-xs text-fg-2">{startNote}</p>}
          </div>
        )}

        {editable && gaps.length > 0 && (
          <ul aria-label={filed ? 'Needs fixing before saving' : 'Needs fixing before approval'} className="list-disc space-y-0.5 pl-5 text-xs text-warning">
            {gaps.map(g => <li key={g}>{g}</li>)}
          </ul>
        )}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      </div>

      {filed && (canChangeFiled || canStop) && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-line-soft px-3.5 py-2.5" data-testid="outcome-proposal-filed-actions">
          {changing ? (
            <>
              <Button variant="primary" loading={busy === 'change'} disabled={!check.ok || !dirty || (!!busy && busy !== 'change')} onClick={() => void runFiled('change')}>
                {openCards.length === 1 ? 'Save changes to the card' : 'Save changes to the cards'}
              </Button>
              <Button variant="ghost" disabled={!!busy} onClick={() => { setDraft(view.proposal); setChanging(false); setError(null) }}>
                Cancel
              </Button>
              <span className="text-xs text-fg-3">Saving updates {openCards.map(c => `#${c.id}`).join(', ')}. The work keeps running.</span>
            </>
          ) : confirmStop ? (
            <>
              <span className="text-sm text-fg-0">Stop this work? It cancels {openCards.map(c => `#${c.id}`).join(', ')}.</span>
              <Button variant="danger" loading={busy === 'stop'} disabled={!!busy && busy !== 'stop'} onClick={() => void runFiled('stop')}>
                Yes, stop it
              </Button>
              <Button variant="ghost" disabled={!!busy} onClick={() => setConfirmStop(false)}>
                Keep it running
              </Button>
            </>
          ) : (
            <>
              {canChangeFiled && (
                <Button variant="secondary" leftIcon={<Pencil className="h-3.5 w-3.5" />} disabled={!!busy} onClick={() => setChanging(true)}>
                  Edit
                </Button>
              )}
              {canStop && (
                <Button variant="ghost" leftIcon={<Square className="h-3.5 w-3.5" />} disabled={!!busy} onClick={() => setConfirmStop(true)}>
                  Stop
                </Button>
              )}
              <span className="text-xs text-fg-3">Edit changes the filed {openCards.length === 1 ? 'card' : 'cards'}. Stop cancels {openCards.length === 1 ? 'it' : 'them'}.</span>
            </>
          )}
        </footer>
      )}
      {waiting && (
        // obj 904929: the open card is long; this row stays at the bottom of the chat while the card is on screen
        // (--chat-pad-bottom: the message list's own bottom padding, so nothing shows under the row).
        <footer className="sticky bottom-[calc(var(--chat-pad-bottom,0px)*-1)] z-10 flex flex-wrap items-center gap-2 rounded-b-lg border-t border-line-soft bg-surface-2 px-3.5 py-2.5" data-testid="outcome-proposal-actions">
          <Button variant="primary" loading={busy === 'approve'} disabled={!check.ok || (!!busy && busy !== 'approve')} onClick={() => run('approve', !!duplicate)}>
            {duplicate ? 'File anyway and start' : 'Approve and start'}
          </Button>
          {dirty && (
            <Button variant="secondary" loading={busy === 'save'} disabled={!check.ok || (!!busy && busy !== 'save')} onClick={() => run('save')}>
              Save changes
            </Button>
          )}
          <Button variant="ghost" loading={busy === 'discard'} disabled={!!busy && busy !== 'discard'} onClick={() => run('discard')}>
            Discard
          </Button>
          {canReply && !replying && (
            <Button variant="ghost" leftIcon={<CornerDownRight className="h-3.5 w-3.5" />} disabled={!!busy} onClick={() => setReplying(true)}>
              Reply
            </Button>
          )}
          <span className="text-xs text-fg-3">Nothing is filed until you approve.</span>
        </footer>
      )}
      {canReply && replying && (
        <ProposalReply
          view={view}
          draft={check.proposal}
          dirty={dirty}
          onClose={() => setReplying(false)}
          onSent={() => {
            setReplying(false)
            void onReload?.()
          }}
        />
      )}
    </section>
  )
}
