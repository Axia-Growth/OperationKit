import type { ReactNode } from 'react'
import { ChevronLeft, X } from 'lucide-react'
import { Button, IconButton, cn } from '../ui'
import { SegmentedControl } from '../ui/SegmentedControl'
import { BotActivityFeed } from './BotActivityFeed'
import { BotLoopsTab } from './BotLoopsTab'
import { BotWorkTab } from './BotWorkTab'
import { needsYouChipLabel, type WorkView } from './bot-chat-panels'
import type { LoopsSummary } from '../loops/loops-api'
import type { ChatAgentInfo } from './types'

/* The Work panel (obj 902441): a bot's Loops and Runs in ONE panel, opened from
   the "4 loops · 6 runs" chip in the bot's header. It replaced the Loops and
   Runs tabs of the old view-tab row.

   From 1280px it is a drawer on the right, beside the conversation. Below
   1280px (phone, Surface Duo, tablet) it is a full-screen sheet with Back at
   the start of its header, the drill-in pattern of the Feed (obj 902414) and
   the Bots list (obj 902375). The open tab is in the URL (?view=loops | work |
   activity), so a link opens it and the browser's Back closes it. */

/** From 1280px the panel sits beside the chat; below it covers the bot's page. */
export const WORK_PANEL_CLASS =
  'absolute inset-0 z-20 flex min-h-0 flex-col bg-canvas xl:static xl:z-auto xl:w-[440px] xl:shrink-0 xl:border-l xl:border-line-default'

export function BotWorkPanel({
  agent,
  view,
  onView,
  onClose,
  loopsOn,
  loopsWorkspace,
  loopSummary,
  runs,
  needsYou,
  readyForReview,
  bots,
  onStartLoop,
}: {
  agent: ChatAgentInfo
  view: WorkView
  onView: (v: WorkView) => void
  onClose: () => void
  /** Loops are switched on: the Loops tab shows. */
  loopsOn: boolean
  loopsWorkspace?: string
  loopSummary: LoopsSummary | null
  /** Running + in review + queued cards (the old Runs tab count). */
  runs?: number
  /** The header's Needs-you number (needsYouNow). */
  needsYou: number
  /** Cards whose finished work is ready for the person's review. */
  readyForReview: number
  bots?: ChatAgentInfo[]
  onStartLoop?: () => void
}) {
  const shown: WorkView = view === 'loops' && !loopsOn ? 'work' : view
  const summaryLine: ReactNode[] = []
  if (needsYou > 0) summaryLine.push(<span key="n" className="font-medium text-sig-needs-text">{needsYouChipLabel(needsYou)}</span>)
  if (readyForReview > 0) summaryLine.push(<span key="r" className="text-sig-review-text">{readyForReview} ready for review</span>)
  return (
    <aside
      id="bot-work-panel"
      aria-label={`${agent.name}'s work`}
      data-testid="bot-work-panel"
      data-view={shown}
      className={WORK_PANEL_CLASS}
    >
      <header className="flex items-center gap-2 border-b border-line-default bg-canvas px-2 py-2 sm:px-4">
        <Button
          size="sm"
          variant="ghost"
          onClick={onClose}
          aria-label={`Back to the conversation with ${agent.name}`}
          data-testid="work-panel-back"
          className="-ml-1 shrink-0 px-2 xl:hidden"
          leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
        >
          Back
        </Button>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-heading text-primary">Work</h3>
          <p className="truncate text-caption text-secondary" data-testid="work-panel-summary">
            {summaryLine.length > 0
              ? summaryLine.map((part, i) => <span key={i}>{i > 0 && ' · '}{part}</span>)
              : `${agent.name}'s loops, cards and activity`}
          </p>
        </div>
        <IconButton label="Close work panel" onClick={onClose} className="hidden xl:inline-flex" data-testid="work-panel-close">
          <X aria-hidden="true" className="h-5 w-5" />
        </IconButton>
      </header>
      <div className="border-b border-line-default px-3 py-2 sm:px-4">
        <SegmentedControl
          label={`${agent.name} work`}
          value={shown}
          onChange={k => onView(k as WorkView)}
          items={[
            ...(loopsOn ? [{ key: 'loops', label: 'Loops', count: loopSummary ? loopSummary.active : undefined }] : []),
            { key: 'work', label: 'Runs', count: runs },
            { key: 'activity', label: 'Activity' },
          ]}
        />
      </div>
      <div className={cn('relative min-h-0 flex-1 overflow-y-auto overscroll-contain')} data-testid="bot-runs">
        {shown === 'loops' && (
          <BotLoopsTab agent={agent} workspace={loopsWorkspace} summary={loopSummary} bots={bots} onStartLoop={onStartLoop} />
        )}
        {shown === 'work' && <BotWorkTab agent={agent} />}
        {shown === 'activity' && <BotActivityFeed agent={agent} />}
      </div>
    </aside>
  )
}
