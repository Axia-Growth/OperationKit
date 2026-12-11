import { GitPullRequest, ListTree } from 'lucide-react'
import { RUNTIME_WAIT_LABEL, type Objective, type ObjectiveStatus } from '@operationkit/shared'
import { Button, Checkbox, RowButton, StatusChip, cn, type ChipTone } from '../components/ui'
import { formatAbsoluteTime, formatRelativeTime, formatShortAgo } from '../lib/format'
import { boardCardActionsFor } from '../lib/statusActions'
import { boardLaneOf, isWaitingOnSystem, LANE_META, type BoardLane } from '../lib/boardColumns'
import { OwnerLine } from '../components/OwnerTag'
import { CardNumber } from '../components/CardNumber'
import { CardLoopChip } from '../components/loop-page/LoopChip'

/**
 * The status chip a board card shows (obj 902312): the lane's own words and
 * colour, with two finer labels — a queued card says "Queued" in Planning, and
 * a card whose AI review is running says "AI review" in Working.
 * 'Needs you' is orange and 'Ready for review' is violet (Operator's rule).
 */
export function cardChipOf(o: Objective, lane?: BoardLane | null): { tone: ChipTone; label: string; title?: string } {
  const l = lane ?? boardLaneOf(o)
  if (o.status === 'cancelled') return { tone: 'neutral', label: 'Retired' }
  if (!l) return { tone: 'neutral', label: o.status }
  // obj 902850: a card that is only waiting on the system says so in plain
  // words (Waiting for seat / Retrying / Blocked), with the reason on hover.
  // A card in Needs you keeps its own chip: the person's ask comes first.
  const wait = o.runtime_wait
  if (wait && (l === 'working' || l === 'planning') && wait.state !== 'queued') {
    return { tone: wait.state === 'blocked' ? 'bad' : 'warn', label: RUNTIME_WAIT_LABEL[wait.state], title: wait.reason }
  }
  if (l === 'planning' && o.status === 'queue') return { tone: 'neutral', label: 'Queued' }
  if (l === 'working' && o.status === 'ai_review') return { tone: 'working', label: 'AI review' }
  return { tone: LANE_META[l].tone, label: LANE_META[l].label }
}

/** The pill's words on a board card: "Ready for review" reads "Review" so the meta row fits a 256px lane. */
const CARD_CHIP_SHORT: Record<string, string> = { 'Ready for review': 'Review' }

/** The rows every board card has, in order (obj 902553). The card test asserts exactly these. */
export const BOARD_CARD_ROWS = ['card-row-title', 'card-row-meta', 'card-row-footer'] as const

/**
 * THE board card (obj 902553, Operator Dec 7: "one clean layout"). Every lane —
 * Planning, Working, Needs you, Ready for review, Done — renders this one
 * component, so the lanes cannot drift apart again. Always the same rows:
 *
 *   1. title            clamped to 3 lines, opens the card drawer
 *   2. meta (one line)  status pill (a live session breathes in its dot) · #id ·
 *                       owner as plain truncated text, bot or person alike
 *   3. footer (one line) PR link · "n sub-cards" · loop  ………  short relative time
 *   4. actions          only the lane's moves (boardCardActionsFor), same size
 *                       and place on every card; none in Planning / Working
 *
 * Nothing else on the face: the repo / project / workspace, the sub-card list,
 * the edit pencil and the other status moves are in the card drawer.
 */
export function PreviewCard({
  objective,
  children,
  lane: givenLane,
  onOpen,
  onChangeStatus,
  selectable = false,
  selected = false,
  onToggleSelect,
  active = false,
}: {
  objective: Objective
  /** Its sub-cards: the card shows only how many ("3 sub-cards"). */
  children?: Objective[]
  /** The lane the card sits in (the board passes it; derived when omitted). */
  lane?: BoardLane | null
  onOpen: (o: Objective) => void
  onChangeStatus: (id: number, status: ObjectiveStatus) => void
  /** obj 900869: Needs You bulk triage — show a select box on the card. */
  selectable?: boolean
  selected?: boolean
  onToggleSelect?: (id: number, shiftKey: boolean) => void
  /** This card is open in the drawer. */
  active?: boolean
}) {
  const lane = givenLane === undefined ? boardLaneOf(objective, children) : givenLane
  const chip = cardChipOf(objective, lane)
  // A card waiting on the system has no session running: its dot does not breathe.
  const waiting = isWaitingOnSystem(objective)
  const isLive = !waiting && lane === 'working' && objective.session_id != null && objective.session_id !== ''
  const actions = boardCardActionsFor(lane, objective.status)
  const updatedShort = formatShortAgo(objective.updated_at) || '—'
  const updatedTitle = `Updated ${formatRelativeTime(objective.updated_at)} (${formatAbsoluteTime(objective.updated_at)})`
  const prLabel = objective.pr_number ? `Pull request #${objective.pr_number}` : 'Pull request'
  const subTotal = children?.length ?? 0
  const subDone = children?.filter(c => c.status === 'done').length ?? 0

  return (
    <article
      data-testid="board-card"
      data-id={objective.id}
      data-lane={lane ?? undefined}
      data-live={isLive ? '1' : undefined}
      data-wait={waiting ? objective.runtime_wait?.state : undefined}
      data-active={active ? '1' : undefined}
      className={cn(
        'cc-ws-card',
        (selectable && selected) || active ? 'border-accent-solid ring-1 ring-accent-solid' : undefined,
      )}
      data-selected={selectable ? (selected ? '1' : '0') : undefined}
    >
      <div className="flex flex-col gap-2 p-3">
        <div data-testid="card-row-title" className="flex min-w-0 items-start gap-2">
          {selectable && (
            <Checkbox
              checked={selected}
              onChange={() => { /* handled on click so the shift key is known */ }}
              onClick={e => onToggleSelect?.(objective.id, e.shiftKey)}
              aria-label={`Select #${objective.id} ${objective.title}`}
              data-testid="triage-select"
              className="mt-1"
            />
          )}
          <RowButton
            onClick={() => onOpen(objective)}
            data-testid="card-title"
            title={objective.title}
            className="min-w-0 flex-1 rounded-sm text-body-strong text-primary [overflow-wrap:anywhere] hover:text-accent-text"
          >
            <span className="line-clamp-3">{objective.title}</span>
          </RowButton>
        </div>

        <div data-testid="card-row-meta" className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden whitespace-nowrap">
          {/* obj 902850: a waiting chip carries its reason on hover (and for screen readers). */}
          <span className="inline-flex shrink-0" title={chip.title} data-testid={waiting ? 'card-wait' : 'card-chip'}>
            <StatusChip tone={chip.tone} size="sm" dot={!isLive}>
              {/* The old separate "live" dot, folded into the pill: a breathing dot. */}
              {isLive && <span aria-hidden="true" data-testid="card-live" className="cc-live-breathe inline-block h-1.5 w-1.5 shrink-0" />}
              {CARD_CHIP_SHORT[chip.label] ?? chip.label}
              {isLive && <span className="sr-only"> (live)</span>}
            </StatusChip>
            {chip.title && <span className="sr-only">. {chip.title}</span>}
          </span>
          {/* obj 901080: the card number bots and messages use; click copies it. */}
          <CardNumber id={objective.id} className="text-caption" />
          <OwnerLine objective={objective} className="flex-1" />
        </div>

        <div data-testid="card-row-footer" className="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden whitespace-nowrap text-caption text-secondary">
          <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-hidden">
            {objective.pr_url && (
              <a
                href={objective.pr_url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="card-pr"
                aria-label={prLabel}
                title={prLabel}
                className="inline-flex min-w-0 shrink-0 items-center gap-1 text-accent-text hover:underline"
                onClick={e => e.stopPropagation()}
              >
                <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{objective.pr_number ? `#${objective.pr_number}` : 'PR'}</span>
              </a>
            )}
            {subTotal > 0 && (
              <span
                data-testid="card-subcards"
                className="inline-flex min-w-0 items-center gap-1 text-tertiary"
                title={`${subDone} of ${subTotal} sub-cards done. Open the card to see them.`}
              >
                <ListTree className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{subTotal} sub-card{subTotal === 1 ? '' : 's'}</span>
              </span>
            )}
            {/* obj 902223: the loop it is part of (one batched read per board; nothing while loops are off). */}
            <CardLoopChip cardId={objective.id} compact className="shrink-0 py-0" />
          </div>
          <span data-testid="card-updated" className="shrink-0 tabular-nums text-tertiary" title={updatedTitle}>{updatedShort}</span>
        </div>

        {actions.length > 0 && (
          <div data-testid="card-actions" className="flex min-w-0 flex-nowrap items-center justify-end gap-1.5">
            {actions.map(a => (
              <Button
                key={a.label}
                size="xs"
                onClick={() => onChangeStatus(objective.id, a.target)}
                // obj 900750 / 900807: only the card's main move gets the accent,
                // and as an outline — the board's one filled button is + New.
                variant="secondary"
                className={a.variant === 'primary'
                  ? 'border-accent-solid text-accent-text hover:border-accent-solid-hover'
                  : undefined}
              >
                {a.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </article>
  )
}
