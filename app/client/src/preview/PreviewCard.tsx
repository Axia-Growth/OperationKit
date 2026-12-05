import { Building2, Folder, GitPullRequest, Pencil } from 'lucide-react'
import type { Objective, ObjectiveStatus } from '@operationkit/shared'
import { LiveBadge } from '../components/design/primitives'
import { Button, Checkbox, IconButton, RowButton, StatusChip, cn, type ChipTone } from '../components/ui'
import { PreviewWorkers } from './PreviewWorkers'
import { formatDateTime } from '../lib/format'
import { actionStatusOf, statusActionsFor } from '../lib/statusActions'
import { boardLaneOf, LANE_META, type BoardLane } from '../lib/boardColumns'
import { OwnerTag } from '../components/OwnerTag'
import { CardNumber } from '../components/CardNumber'
import { CardLoopChip } from '../components/loop-page/LoopChip'

/**
 * The status chip a board card shows (obj 902312): the lane's own words and
 * colour, with two finer labels — a queued card says "Queued" in Planning, and
 * a card whose AI review is running says "AI review" in Working.
 * 'Needs you' is orange and 'Ready for review' is violet (Operator's rule).
 */
export function cardChipOf(o: Objective, lane?: BoardLane | null): { tone: ChipTone; label: string } {
  const l = lane ?? boardLaneOf(o)
  if (o.status === 'cancelled') return { tone: 'neutral', label: 'Retired' }
  if (!l) return { tone: 'neutral', label: o.status }
  if (l === 'planning' && o.status === 'queue') return { tone: 'neutral', label: 'Queued' }
  if (l === 'working' && o.status === 'ai_review') return { tone: 'working', label: 'AI review' }
  return { tone: LANE_META[l].tone, label: LANE_META[l].label }
}

/**
 * Board card (Calm redesign, Figma 32:167, obj 902312): title, status chip,
 * the card number and the owner bot. Under that, only what the card has: the
 * loop it is part of, its pull request, project and organization. The title
 * opens the card drawer; the status moves (Start, Mark done, Send back …) stay
 * on the card so nothing the old board could do is lost.
 */
export function PreviewCard({
  objective,
  children,
  lane,
  onOpen,
  onEdit,
  onChangeStatus,
  showOrgChip = false,
  workspaceLabel,
  selectable = false,
  selected = false,
  onToggleSelect,
  active = false,
}: {
  objective: Objective
  children?: Objective[]
  /** The lane the card sits in (the board passes it; derived when omitted). */
  lane?: BoardLane | null
  onOpen: (o: Objective) => void
  onEdit?: (o: Objective) => void
  onChangeStatus: (id: number, status: ObjectiveStatus) => void
  /** When true (All-Organizations view), render the workspace as a prominent chip */
  showOrgChip?: boolean
  /** Display label for a workspace slug (useWorkspaces().labelOf). */
  workspaceLabel?: (slug: string) => string
  /** obj 900869: Needs You bulk triage — show a select box on the card. */
  selectable?: boolean
  selected?: boolean
  onToggleSelect?: (id: number, shiftKey: boolean) => void
  /** This card is open in the drawer. */
  active?: boolean
}) {
  // obj 900669 — a review card with an agent still running on it is shown in
  // Working by boardColumnOf, so it offers Working's moves too.
  const shownStatus: ObjectiveStatus = actionStatusOf(objective)
  const isLive = shownStatus === 'working' && objective.session_id != null
  const chip = cardChipOf(objective, lane)
  const actions = statusActionsFor(shownStatus)
  const waitsOnPerson = objective.status === 'review' && shownStatus === 'review'
  const updated = formatDateTime(objective.updated_at)

  return (
    <article
      data-testid="board-card"
      data-id={objective.id}
      data-active={active ? '1' : undefined}
      className={cn(
        'cc-ws-card',
        (selectable && selected) || active ? 'border-accent-solid ring-1 ring-accent-solid' : undefined,
      )}
      data-selected={selectable ? (selected ? '1' : '0') : undefined}
    >
      <div className="flex flex-col gap-2 p-3">
        <div className="flex items-start gap-2">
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
            title="Open this card"
            className="min-w-0 flex-1 break-words rounded-sm text-body-strong text-primary [overflow-wrap:anywhere] hover:text-accent-text"
          >
            {objective.title}
          </RowButton>
          {onEdit && (
            <IconButton
              size="sm"
              label="Edit card"
              onClick={() => onEdit(objective)}
              className="-my-1 shrink-0 text-tertiary hover:text-primary max-sm:-my-3"
            >
              <Pencil className="h-3.5 w-3.5" />
            </IconButton>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <StatusChip tone={chip.tone}>{chip.label}</StatusChip>
          {/* obj 901080: the card number bots and messages use; click copies it. */}
          <CardNumber id={objective.id} />
          {isLive && <LiveBadge />}
          {/* obj 900869: the owner — the bot while it works, the person once it needs one. */}
          <OwnerTag objective={objective} />
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-secondary">
          {/* obj 902223: "Part of loop" chip (one batched read per board; nothing while loops are off). */}
          <CardLoopChip cardId={objective.id} />
          {objective.pr_url && (
            <a
              href={objective.pr_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-w-0 max-w-full items-center gap-1 text-accent-text hover:underline"
              onClick={e => e.stopPropagation()}
            >
              <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">PR #{objective.pr_number ?? ''}</span>
            </a>
          )}
          {objective.project && <span className="min-w-0 max-w-full truncate" title={objective.project}>{objective.project}</span>}
          {objective.project_name && (
            <span
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-pill bg-inset px-1.5 py-px"
              title={`Project: ${objective.project_name}`}
              data-testid="project-chip"
            >
              {objective.project_color ? (
                <span
                  className="h-1.5 w-1.5 flex-shrink-0 rounded-full"
                  style={{ backgroundColor: objective.project_color }}
                  aria-hidden="true"
                />
              ) : (
                <Folder className="h-2.5 w-2.5 shrink-0 opacity-60" aria-hidden="true" />
              )}
              <span className="truncate">{objective.project_name}</span>
            </span>
          )}
          {objective.workspace && showOrgChip && (
            <span
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-pill bg-inset px-1.5 py-px"
              title={`Workspace: ${workspaceLabel ? workspaceLabel(objective.workspace) : objective.workspace}`}
              data-testid="org-chip"
            >
              <Building2 className="h-2.5 w-2.5 shrink-0 opacity-60" aria-hidden="true" />
              <span className="truncate">{workspaceLabel ? workspaceLabel(objective.workspace) : objective.workspace}</span>
            </span>
          )}
          <span className="ml-auto tabular-nums text-tertiary" title={updated.title}>{updated.label}</span>
        </div>

        {children && children.length > 0 && (
          <PreviewWorkers workers={children} onOpen={onOpen} onEdit={onEdit} />
        )}

        {actions.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {actions.map((a, i) => (
              <Button
                key={a.target}
                size="xs"
                onClick={() => onChangeStatus(objective.id, a.target)}
                // obj 900750 / 900807: only a card waiting on a person gets the
                // accent, and as an outline — the board's one filled button is + New.
                variant="secondary"
                className={waitsOnPerson && i === 0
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
