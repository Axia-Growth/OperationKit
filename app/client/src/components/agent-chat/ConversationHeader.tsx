import { useState } from 'react'
import { ChevronLeft, MoreHorizontal, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { Button, IconButton, cn } from '../ui'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../ui/Menu'
import { AgentAvatar } from './ChatItems'
import { FullAccessBadge } from './FullAccessBadge'
import { needsYouChipLabel, type ThreadSelection } from './bot-chat-panels'
import { friendlyModelName, type PanelRequest } from './chat-helpers'
import { PROVIDER_LABELS, type ChatAgentInfo, type ChatThread } from './types'

export interface ConversationHeaderProps {
  agent: ChatAgentInfo
  compact: boolean
  sheetOpen: boolean
  listCollapsed: boolean
  onToggleList?: () => void
  onBack: () => void
  needsYou: number
  readyForReview: number
  needsOpen: boolean
  onToggleNeeds: () => void
  workOpen: boolean
  workLabel: string
  loopsOn?: boolean | null
  onPanel: (next: PanelRequest, opts?: { replace?: boolean }) => void
  hasToolCatalog: boolean
  botPanelOpen: boolean
  onToggleBotPanel: () => void
  spokenSupported: boolean
  spokenOn: boolean
  onToggleSpoken: () => void
  infoOpen: boolean
  onToggleInfo: () => void
  threads: ChatThread[]
  onOpenSide: (t: ThreadSelection) => void
  canClear: boolean
  onClear: () => void
}

export function ConversationHeader({
  agent,
  compact,
  sheetOpen,
  listCollapsed,
  onToggleList,
  onBack,
  needsYou,
  readyForReview,
  needsOpen,
  onToggleNeeds,
  workOpen,
  workLabel,
  loopsOn,
  onPanel,
  hasToolCatalog,
  botPanelOpen,
  onToggleBotPanel,
  spokenSupported,
  spokenOn,
  onToggleSpoken,
  infoOpen,
  onToggleInfo,
  threads,
  onOpenSide,
  canClear,
  onClear,
}: ConversationHeaderProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const answeredBy = `${PROVIDER_LABELS[agent.answered_by.id]}${agent.answered_by.model ? ` · ${friendlyModelName(agent.answered_by.model)}` : ''}`

  return (
    <header
      data-compact={compact ? 'true' : undefined}
      data-testid="bot-header"
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-default bg-canvas px-2 sm:flex-nowrap sm:px-4',
        compact ? 'py-0.5' : 'py-2',
        sheetOpen && 'invisible',
      )}
    >
      {/* obj 902375: below 1280px the chat has the page; Back returns to the bot list. */}
      <Button
        size="sm"
        variant="ghost"
        aria-label="Back to all agents"
        data-testid="bots-back"
        onClick={onBack}
        className="-ml-1 shrink-0 px-2 xl:hidden"
        leftIcon={<ChevronLeft aria-hidden="true" className="h-4 w-4" />}
      >
        <span className={cn(compact && 'sr-only')}>Back</span>
      </Button>
      {onToggleList && (
        <IconButton label={listCollapsed ? 'Show agent list' : 'Hide agent list'} aria-expanded={!listCollapsed} onClick={onToggleList} className="hidden xl:inline-flex" data-testid="bots-list-toggle">
          {listCollapsed ? <PanelLeftOpen aria-hidden="true" className="h-4 w-4" /> : <PanelLeftClose aria-hidden="true" className="h-4 w-4" />}
        </IconButton>
      )}
      <AgentAvatar agent={agent} size={compact ? 'sm' : undefined} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className={cn('min-w-0 truncate text-primary', compact ? 'text-body-strong' : 'text-heading')}>{agent.name}</h2>
          {/* obj 900972: Full access, with the workspace and the expiry when one is set. */}
          {!compact && <FullAccessBadge access={agent.full_access} variant="full" />}
        </div>
        <p className={cn('hidden truncate text-caption text-secondary', !compact && 'sm:block')}>
          Answers with <span className="text-fg-1" title={agent.answered_by.model ?? undefined}>{answeredBy}</span>
          {agent.version && <span> · v{agent.version}</span>}
        </p>
      </div>
      {/* The chips: beside the name from 640px; on a phone, a line of their own under it. */}
      <div
        data-testid="bot-header-chips"
        className={cn('order-last flex basis-full items-center gap-1.5 pl-11 sm:order-none sm:basis-auto sm:pl-0', compact && 'hidden')}
      >
        {needsYou > 0 && (
          <button
            type="button"
            data-testid="bot-needs-you-chip"
            onClick={onToggleNeeds}
            aria-expanded={needsOpen}
            aria-controls="bot-needs-you-panel"
            aria-label={`${needsYouChipLabel(needsYou)}: ${needsOpen ? 'hide' : 'show'} what ${agent.name} needs from you`}
            title={readyForReview > 0 ? `${readyForReview} more ready for your review` : undefined}
            className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-pill bg-sig-needs-tint px-2.5 text-caption font-medium tabular-nums text-sig-needs-text hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
          >
            {needsYouChipLabel(needsYou)}
          </button>
        )}
        <button
          type="button"
          data-testid="bot-work-chip"
          aria-expanded={workOpen}
          aria-controls="bot-work-panel"
          aria-label={`${workLabel}: ${workOpen ? 'close' : 'open'} ${agent.name}'s work`}
          onClick={() => (workOpen ? onPanel(null) : onPanel({ view: loopsOn === true ? 'loops' : 'work' }))}
          className={cn(
            'inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-pill border px-2.5 text-caption font-medium tabular-nums transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus',
            workOpen ? 'border-line-strong bg-hover text-primary' : 'border-line-default text-secondary hover:bg-hover hover:text-primary',
          )}
        >
          {workLabel}
        </button>
      </div>
      <div className={cn('flex shrink-0 items-center', compact && 'hidden')} data-testid="bot-header-actions">
        <Menu open={moreOpen} onOpenChange={setMoreOpen}>
          <MenuTrigger
            aria-label={`More for ${agent.name}`}
            data-testid="bot-header-more"
            className="grid h-10 w-10 place-items-center rounded-md text-secondary outline-none hover:bg-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-accent-focus"
          >
            <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
          </MenuTrigger>
          <MenuContent aria-label={`More for ${agent.name}`} side="bottom" align="end" className="w-64">
            {hasToolCatalog && (
              <MenuItem value="setup" label="Setup" onSelect={() => onPanel({ view: 'setup' })}>
                Setup
              </MenuItem>
            )}
            <MenuItem value="bot-messages" label="Agent messages" onSelect={onToggleBotPanel}>
              {botPanelOpen ? 'Hide agent messages' : 'Agent messages'}
            </MenuItem>
            {spokenSupported && (
              <MenuItem value="speak" label="Read replies aloud" onSelect={onToggleSpoken}>
                {spokenOn ? 'Mute: stop reading replies aloud' : 'Read replies aloud'}
              </MenuItem>
            )}
            <MenuItem value="info" label="How to use" onSelect={onToggleInfo}>
              {infoOpen ? `Hide how to use ${agent.name}` : `How to use ${agent.name}`}
            </MenuItem>
            {threads.length > 0 && <MenuSeparator />}
            {threads.map(t => (
              <MenuItem key={t.id} value={`thread-${t.id}`} label={`Side thread ${t.title}`} onSelect={() => onOpenSide(t.id)}>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {t.message_count > 0 && <span className="pl-3 text-caption tabular-nums text-tertiary">{t.message_count}</span>}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem value="clear" label="Clear conversation" danger disabled={!canClear} onSelect={onClear}>
              Clear conversation
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </header>
  )
}
