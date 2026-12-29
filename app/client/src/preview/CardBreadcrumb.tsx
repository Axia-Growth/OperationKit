import type { MouseEvent } from 'react'
import { ArrowLeft } from 'lucide-react'
import type { Objective } from '@operationkit/shared'
import { Breadcrumb, type BreadcrumbItem } from '../components/ui'
import { useWorkspaces } from '../hooks/useWorkspaces'
import { useCardLoop } from '../components/loop-page/cardLoops'
import { BOARD_ROUTE, loopRoute } from '../lib/routes'
import { formatLoopId } from '../../../shared/loops'

/**
 * True when this tab has an earlier page of the app to go back to. The router
 * numbers its history entries (`history.state.idx`): 0 is the page the tab
 * opened on (a direct link, a bookmark, a new tab), anything above it was
 * reached from inside the app.
 */
export function hasInAppHistory(): boolean {
  const state = window.history.state as { idx?: unknown } | null
  return typeof state?.idx === 'number' && state.idx > 0
}

/**
 * The top row of a card page (obj 904935): a Back link and the trail
 * "Workspace > Board > Goal > Card".
 *
 * - Back returns to where the person came from (the board, a goal, Needs you,
 *   a bot chat). On a direct link there is nothing to return to, so it goes to
 *   the Board. It is a real link to the Board, so it also works in a new tab.
 * - The workspace opens the Board for that workspace; the goal shows only when
 *   the card belongs to one (nothing while goals are switched off).
 */
export function CardBreadcrumb({
  objectiveId,
  objective,
  onNavigate,
  onBack,
}: {
  objectiveId: number
  /** Null while the card is still loading: the trail then ends at "Card #id". */
  objective: Objective | null
  /** In-app navigation to a path. */
  onNavigate: (href: string) => void
  /** Go one step back in this tab's history. */
  onBack: () => void
}) {
  const { labelOf } = useWorkspaces()
  const loop = useCardLoop(objective ? objective.id : null)
  const workspace = objective?.workspace ? String(objective.workspace) : null

  const items: BreadcrumbItem[] = []
  if (workspace) {
    items.push({
      label: labelOf(workspace),
      href: `/w/${workspace}`,
      title: `Workspace: ${labelOf(workspace)}. Open its board.`,
      testId: 'crumb-workspace',
      shrink: true,
      className: 'max-w-[9rem] shrink-[2]',
    })
  }
  items.push({ label: 'Board', href: BOARD_ROUTE, testId: 'crumb-board' })
  if (loop) {
    const ref = formatLoopId(loop.id)
    items.push({
      label: <><span className="font-mono">{ref}</span><span className="hidden sm:inline"> {loop.title}</span></>,
      href: loopRoute(loop.id),
      title: `Goal ${ref}: ${loop.title}. Open the goal.`,
      testId: 'crumb-goal',
      shrink: true,
      // Phone: just "L-13", never cut. Wider: the title too, cut if long.
      className: 'shrink-0 sm:max-w-[18rem] sm:shrink',
    })
  }
  items.push({
    label: objective ? objective.title : `Card #${objectiveId}`,
    title: objective ? objective.title : undefined,
    testId: 'crumb-card',
  })

  function back(e: MouseEvent<HTMLAnchorElement>) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    if (hasInAppHistory()) onBack()
    else onNavigate(BOARD_ROUTE)
  }

  return (
    <div
      data-testid="card-breadcrumb"
      className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 sm:px-4"
    >
      <a
        href={BOARD_ROUTE}
        onClick={back}
        data-testid="card-back"
        className="-ml-1 inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-md px-1.5 text-label text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
      >
        <ArrowLeft aria-hidden="true" className="h-4 w-4 shrink-0" />
        Back
      </a>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-line" />
      <Breadcrumb items={items} onNavigate={onNavigate} className="flex-1" />
    </div>
  )
}
