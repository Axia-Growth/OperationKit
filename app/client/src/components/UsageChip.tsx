import type { MouseEvent } from 'react'
import { Gauge } from 'lucide-react'
import { useSharedTodayUsage } from '../hooks/useTodayUsage'
import { formatCost } from '../lib/format'
import { SYSTEM_ROUTE } from '../lib/routes'
import {
  SPEND_DISCLAIMER,
  formatTokens,
  formatCostShort,
  type UsageTotals,
} from '../lib/usage-totals'
import { cn } from './ui'

/* Always-visible usage in the top bar (obj 901866): today's estimated spend
   and tokens, the same numbers as the System page headline (one shared
   computation, `todayUsageTotals`, over the same GET /api/admin/accounts).
   Clicking goes to System for the breakdown. Admins only: that endpoint is
   admin-only and install-wide, so a member never sees, or fetches, it.
   The poll itself lives in hooks/useTodayUsage.tsx. */

/** Screen-reader / tooltip text: the numbers, then the disclaimer word for word. */
export function usageChipLabel(t: UsageTotals): string {
  return `Usage today: ${formatCost(t.cost)} estimated, ${formatTokens(t.tokens)} tokens. ${SPEND_DISCLAIMER} Open System for the breakdown.`
}

/**
 * A plain link like the rest of the top bar (Layout does its own client-side
 * navigation through `onClick`). `compact` is the phone bar: dollars only.
 */
export function UsageChip({
  enabled,
  compact = false,
  iconOnly = false,
  active = false,
  pollMs,
  onClick,
  className,
}: {
  enabled: boolean
  compact?: boolean
  /** The gauge alone (the collapsed sidebar, obj 902359); the numbers stay in the name and tooltip. */
  iconOnly?: boolean
  active?: boolean
  pollMs?: number
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void
  className?: string
}) {
  // obj 902477 (F13): Layout's one poll when there is one, else its own.
  const totals = useSharedTodayUsage(enabled, pollMs)
  if (!enabled || !totals) return null
  const label = usageChipLabel(totals)
  return (
    <a
      href={SYSTEM_ROUTE}
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-current={active ? 'page' : undefined}
      data-testid="usage-chip"
      data-cost={totals.cost}
      data-tokens={totals.tokens}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-line py-1 text-xs tabular-nums outline-none transition-colors duration-fast ease-out focus-visible:ring-2 focus-visible:ring-accent/60',
        iconOnly ? 'h-8 w-8 justify-center px-0' : compact ? 'px-1.5' : 'px-2',
        active ? 'bg-surface-selected text-fg-0' : 'bg-surface-1 text-fg-2 hover:border-line-strong hover:bg-surface-3 hover:text-fg-0',
        // The collapsed sidebar: a plain icon like its neighbours, no box.
        iconOnly && !active && 'border-transparent bg-transparent hover:border-transparent',
        className,
      )}
    >
      {/* The phone bar has no room for the icon next to the workspace switcher. */}
      {!compact && <Gauge className={iconOnly ? 'h-4 w-4 shrink-0 text-fg-2' : 'h-3.5 w-3.5 shrink-0 text-fg-3'} aria-hidden="true" />}
      {iconOnly ? null : compact ? (
        <span aria-hidden="true" data-testid="usage-chip-cost" className="font-medium text-fg-1">{formatCostShort(totals.cost)}</span>
      ) : (
        <span aria-hidden="true" className="flex items-baseline gap-1">
          <span data-testid="usage-chip-cost" className="font-medium text-fg-1">{formatCost(totals.cost)}</span>
          <span className="text-fg-3">est.</span>
          <span className="hidden text-fg-3 lg:inline">·</span>
          <span data-testid="usage-chip-tokens" className="hidden text-fg-2 lg:inline">{formatTokens(totals.tokens)} tokens</span>
          <span className="hidden text-fg-3 xl:inline">today</span>
        </span>
      )}
    </a>
  )
}
