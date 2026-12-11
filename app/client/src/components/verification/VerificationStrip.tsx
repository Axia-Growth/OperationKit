import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { ChevronDown, ChevronRight, GitPullRequest, RefreshCw } from 'lucide-react'
import {
  checksText,
  checksTone,
  prStateText,
  prStateTone,
  reviewRequestLabel,
  reviewText,
  reviewTone,
  verificationChips,
  verificationIsEmpty,
  type CardVerification,
  type VerificationPr,
  type VerificationTone,
} from '../../../../shared/card-verification'
import { api } from '../../lib/api'
import { formatAbsoluteTime, formatRelativeTime } from '../../lib/format'
import { renderMarkdown } from '../../lib/markdown'
import { Button, FOCUS_RING, SectionLabel, cn } from '../ui'
import { isDeliveryPipeline } from '../../../../shared/delivery-status'
import { ShippingPipelineView } from './ShippingPipeline'

/* Verification strip (L-27 B2, obj 902848; audit 2026-12-10 §4.3 item 3,
   "Verify without page-hopping").

   One compact line a person can read without leaving the page they are on:

     [PR 1190 open, not merged] [2 checks failed] [AI review passed] [ARTIFACT.md]   Show details

   and, opened, the proof behind each chip: every pull request with its state
   and the checks GitHub reports now (failed and still-running checks by name),
   the AI review's findings, and the first part of ARTIFACT.md.

   Under the chips, for a card with a pull request on this install's own code,
   the shipping pipeline (obj 902857): PR merged, Public repo synced, Live on
   server (ShippingPipeline.tsx).

   Mounted in the decision pop-up, the loop review panel and the board card
   drawer. It only shows: no button here merges, closes or approves anything.
   Data: GET /api/objectives/:id/verification (the card's own read gate). The
   server keeps GitHub reads for a short time, and a read that failed is shown
   as "could not be read", never as passed. */

const TONE_CHIP: Record<VerificationTone, string> = {
  ok: 'bg-sig-ok-tint text-sig-ok-text',
  warn: 'bg-sig-warn-tint text-sig-warn-text',
  bad: 'bg-sig-bad-tint text-sig-bad-text',
  neutral: 'bg-inset text-secondary',
}

const CHIP = 'inline-flex h-6 max-w-full items-center gap-1 rounded-sm px-2 text-caption font-medium'

/** GitHub's merge state for an open PR, in plain words. */
export function mergeStateText(state: string | null): string | null {
  switch (state) {
    case null: case '': case 'UNKNOWN': return null
    case 'CLEAN': case 'HAS_HOOKS': return 'GitHub says it can be merged.'
    case 'BEHIND': return 'The branch is behind main.'
    case 'BLOCKED': return 'GitHub is blocking the merge (a required check or review is missing).'
    case 'DIRTY': return 'The branch has conflicts with main.'
    case 'UNSTABLE': return 'A check that is not required is failing.'
    case 'DRAFT': return 'The pull request is a draft.'
    default: return `GitHub merge state: ${state.toLowerCase()}.`
  }
}

function isVerification(v: unknown): v is CardVerification {
  const c = v as CardVerification | null
  return !!c && Array.isArray(c.prs) && !!c.review && !!c.artifact
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: CardVerification }
  | { kind: 'error' }
  /** The server gave nothing usable (an older server): show nothing. */
  | { kind: 'absent' }

/** Reads the strip's data for one card. Re-reads when `refreshKey` changes; `refresh()` asks GitHub again. */
export function useCardVerification(objectiveId: number, refreshKey?: string) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const seq = useRef(0)

  const load = useCallback((fresh: boolean) => {
    const mine = ++seq.current
    if (fresh) setRefreshing(true)
    return api.get<CardVerification>(`/objectives/${objectiveId}/verification${fresh ? '?refresh=1' : ''}`)
      .then(r => { if (mine === seq.current) setState(isVerification(r) ? { kind: 'ready', data: r } : { kind: 'absent' }) })
      .catch(() => { if (mine === seq.current) setState({ kind: 'error' }) })
      .finally(() => { if (mine === seq.current) setRefreshing(false) })
  }, [objectiveId])

  useEffect(() => {
    setState(s => (s.kind === 'ready' && s.data.objective_id === objectiveId ? s : { kind: 'loading' }))
    // A newer read (another card, a new refreshKey) bumps `seq`, so an older answer is dropped.
    void load(false)
  }, [objectiveId, refreshKey, load])

  return { state, refreshing, refresh: () => void load(true), reload: () => void load(false) }
}

type AskState = { kind: 'idle' } | { kind: 'asking' } | { kind: 'started' } | { kind: 'refused'; why: string }

/**
 * obj 902852: asks for an AI review of the card (`POST /objectives/:id/request-review`).
 * It only starts a reviewer; the verdict lands on the card. A refusal is shown in
 * the server's own words.
 */
export function useRequestReview(objectiveId: number, onStarted?: () => void) {
  const [ask, setAsk] = useState<AskState>({ kind: 'idle' })
  useEffect(() => { setAsk({ kind: 'idle' }) }, [objectiveId])
  const request = useCallback(() => {
    setAsk({ kind: 'asking' })
    api.post<{ ok?: boolean }>(`/objectives/${objectiveId}/request-review`, {})
      .then(() => { setAsk({ kind: 'started' }); onStarted?.() })
      .catch((err: unknown) => {
        const why = err instanceof Error && err.message ? err.message : 'The review could not be started. Try again in a moment.'
        setAsk({ kind: 'refused', why })
      })
  }, [objectiveId, onStarted])
  return { ask, request }
}

function CardLink({ id, className }: { id: number; className?: string }) {
  const inRouter = useInRouterContext()
  const cls = cn('text-caption text-accent-text hover:underline', FOCUS_RING, className)
  return inRouter
    ? <Link to={`/o/${id}`} className={cls}>Open full card #{id}</Link>
    : <a href={`/o/${id}`} className={cls}>Open full card #{id}</a>
}

function NameList({ label, names, tone }: { label: string; names: string[]; tone: 'bad' | 'warn' }) {
  if (names.length === 0) return null
  return (
    <p className="text-caption text-secondary">
      <span className={tone === 'bad' ? 'font-medium text-sig-bad-text' : 'font-medium text-sig-warn-text'}>{label}:</span>{' '}
      <span className="break-words">{names.join(', ')}</span>
    </p>
  )
}

function PrRow({ pr }: { pr: VerificationPr }) {
  const merge = pr.state === 'open' ? mergeStateText(pr.checks.merge_state) : null
  const label = `PR ${pr.number}`
  return (
    <li data-testid="verification-pr" data-pr-state={pr.state} data-checks={pr.checks.state} className="flex min-w-0 flex-col gap-1 rounded-md bg-inset px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        {pr.url ? (
          <a href={pr.url} target="_blank" rel="noopener noreferrer" className={cn('inline-flex min-w-0 items-center gap-1 text-body-sm font-medium text-accent-text hover:underline', FOCUS_RING)} title={pr.url}>
            <GitPullRequest className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{label}{pr.title ? ` ${pr.title}` : ''}</span>
          </a>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1 text-body-sm font-medium text-primary">
            <GitPullRequest className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{label}
          </span>
        )}
        <span className={cn(CHIP, TONE_CHIP[prStateTone(pr.state)])}>{prStateText(pr.state)}</span>
        <span className={cn(CHIP, TONE_CHIP[checksTone(pr.checks)])}>{checksText(pr.checks)}</span>
      </div>
      <NameList label="Failed" names={pr.checks.failed} tone="bad" />
      <NameList label="Still running" names={pr.checks.pending} tone="warn" />
      {pr.checks.reason && <p className="text-caption text-secondary">{pr.checks.reason}</p>}
      {merge && <p className="text-caption text-secondary">{merge}</p>}
      {pr.checks.checked_at && (
        <p className="text-caption text-tertiary" title={formatAbsoluteTime(pr.checks.checked_at)}>
          Read from GitHub {formatRelativeTime(pr.checks.checked_at)}.
        </p>
      )}
    </li>
  )
}

export function VerificationStripView({
  data,
  defaultOpen = false,
  onRefresh,
  refreshing = false,
  onRequestReview,
  ask = { kind: 'idle' },
  className,
}: {
  data: CardVerification
  defaultOpen?: boolean
  /** Ask GitHub again. Shown only when the card has a pull request. */
  onRefresh?: () => void
  refreshing?: boolean
  /** Ask for an AI review. Shown only when the server says one can be asked for. */
  onRequestReview?: () => void
  ask?: AskState
  className?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  const chips = verificationChips(data)
  const empty = verificationIsEmpty(data)
  const { review, artifact, prs } = data
  const delivery = isDeliveryPipeline(data.delivery) ? data.delivery : null

  return (
    <section
      aria-label={`Verify card ${data.objective_id}`}
      data-testid="verification-strip"
      data-objective-id={data.objective_id}
      className={cn('flex min-w-0 flex-col gap-2 rounded-lg border border-line-default bg-raised px-3 py-2.5', className)}
    >
      {/* Label and toggle on one row, the chips on their own row: reads the same in a narrow drawer and on a phone. */}
      <div className="flex items-center gap-2">
        <SectionLabel>Verify</SectionLabel>
        {!empty && (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen(o => !o)}
            data-testid="verification-toggle"
            className="-mr-1 ml-auto text-secondary"
            leftIcon={open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
          >
            {open ? 'Hide details' : 'Show details'}
          </Button>
        )}
      </div>
      {empty ? (
        <p className="text-caption text-secondary" data-testid="verification-empty">
          Nothing to verify yet: no pull request, no AI review and no ARTIFACT.md.
        </p>
      ) : (
        <ul className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Verification summary" data-testid="verification-chips">
          {chips.map(c => (
            <li key={c.key} className="min-w-0 max-w-full">
              <span data-chip={c.key} data-tone={c.tone} className={cn(CHIP, TONE_CHIP[c.tone])}><span className="truncate">{c.text}</span></span>
            </li>
          ))}
        </ul>
      )}
      {/* obj 902857: is the merged change really live? Always in view, the reasons with the details. */}
      {delivery && (
        <div className="flex min-w-0 flex-col gap-1.5 border-t border-line-default pt-2" data-testid="verification-shipping">
          <SectionLabel>Shipping</SectionLabel>
          <ShippingPipelineView pipeline={delivery} detailed={open} />
        </div>
      )}

      {open && !empty && (
        <div id={panelId} data-testid="verification-details" className="flex min-w-0 flex-col gap-3 border-t border-line-default pt-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <SectionLabel>Pull requests and checks</SectionLabel>
              {prs.length > 0 && onRefresh && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={onRefresh}
                  loading={refreshing}
                  data-testid="verification-refresh"
                  className="ml-auto text-secondary"
                  leftIcon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                >
                  Check again
                </Button>
              )}
            </div>
            {prs.length === 0
              ? <p className="text-body-sm text-secondary" data-testid="verification-no-pr">This card has no pull request.</p>
              : <ul className="flex flex-col gap-1.5">{prs.map(p => <PrRow key={`${p.repo ?? ''}#${p.number}`} pr={p} />)}</ul>}
          </div>

          <div className="flex min-w-0 flex-col gap-1.5" data-testid="verification-review" data-verdict={review.verdict ?? (review.pending ? 'pending' : 'none')}>
            <SectionLabel>AI review</SectionLabel>
            <p className="text-body-sm text-primary">
              <span className={cn(CHIP, TONE_CHIP[reviewTone(review)])}>{reviewText(review)}</span>
              {review.iteration > 1 && <span className="ml-2 text-caption text-tertiary">Review round {review.iteration}</span>}
            </p>
            {review.verdict == null && (
              <p className="text-caption text-secondary">
                {review.pending ? 'The AI review has not given a verdict yet.' : 'No AI review ran on this card, so the work is yours to check.'}
              </p>
            )}
            {review.findings && (
              <div className="max-h-56 overflow-y-auto rounded-md bg-inset px-3 py-2">
                <p className="whitespace-pre-wrap break-words text-caption text-primary [overflow-wrap:anywhere]" data-testid="verification-findings">{review.findings}</p>
              </div>
            )}
            {review.findings_truncated && <p className="text-caption text-tertiary">Showing the first part of the findings.</p>}
            {review.verdict != null && !review.findings && <p className="text-caption text-secondary">The review gave no written findings.</p>}
            {ask.kind === 'started' && (
              <p role="status" className="text-caption text-secondary" data-testid="verification-review-started">
                A new AI review has started. Its verdict will show here when it is done. Nothing passes until then.
              </p>
            )}
            {ask.kind !== 'started' && review.request && onRequestReview && (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="xs" variant="secondary" onClick={onRequestReview} loading={ask.kind === 'asking'} data-testid="verification-request-review">
                  {reviewRequestLabel(review.request)}
                </Button>
                <span className="text-caption text-tertiary">
                  {review.request === 'again'
                    ? 'A new reviewer checks the whole card again. The work is not run again.'
                    : 'A reviewer checks the work against the card. The work is not run again.'}
                </span>
              </div>
            )}
            {ask.kind === 'refused' && (
              <p role="alert" className="text-caption text-danger" data-testid="verification-review-refused">{ask.why}</p>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-1.5" data-testid="verification-artifact" data-exists={artifact.exists ? '1' : '0'}>
            <SectionLabel>ARTIFACT.md</SectionLabel>
            {!artifact.exists && <p className="text-body-sm text-secondary">This card has no ARTIFACT.md.</p>}
            {artifact.exists && artifact.preview && (
              <div
                className="max-h-56 overflow-y-auto rounded-md bg-inset px-3 py-2 text-body-sm leading-relaxed text-primary [overflow-wrap:anywhere]"
                data-testid="verification-artifact-preview"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(artifact.preview) }}
              />
            )}
            {artifact.exists && !artifact.preview && <p className="text-body-sm text-secondary">ARTIFACT.md is there but cannot be shown here.</p>}
            {artifact.truncated && <p className="text-caption text-tertiary">Showing the first part of the file.</p>}
          </div>

          <CardLink id={data.objective_id} className="self-start" />
        </div>
      )}
    </section>
  )
}

/** The strip for one card: fetches, then renders {@link VerificationStripView}. */
export function VerificationStrip({
  objectiveId,
  refreshKey,
  defaultOpen,
  className,
}: {
  objectiveId: number
  /** Re-read when this changes (e.g. the card's status or last update). */
  refreshKey?: string
  defaultOpen?: boolean
  className?: string
}) {
  const { state, refreshing, refresh, reload } = useCardVerification(objectiveId, refreshKey)
  const { ask, request } = useRequestReview(objectiveId, reload)
  if (state.kind === 'absent') return null
  if (state.kind === 'loading') {
    return (
      <p aria-busy="true" data-testid="verification-loading" className={cn('rounded-lg border border-line-default bg-raised px-3 py-2.5 text-caption text-tertiary', className)}>
        Loading pull request, checks and review…
      </p>
    )
  }
  if (state.kind === 'error') {
    return (
      <div data-testid="verification-error" className={cn('flex flex-wrap items-center gap-2 rounded-lg border border-line-default bg-raised px-3 py-2.5 text-caption text-secondary', className)}>
        <span role="alert" className="min-w-0 flex-1">The pull request, checks and review could not be loaded.</span>
        <Button size="xs" variant="ghost" onClick={refresh} loading={refreshing}>Try again</Button>
      </div>
    )
  }
  return <VerificationStripView data={state.data} defaultOpen={defaultOpen} onRefresh={refresh} refreshing={refreshing} onRequestReview={request} ask={ask} className={className} />
}
