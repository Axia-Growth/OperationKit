import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import { Gauge } from 'lucide-react'
import { api } from '../lib/api'
import { formatCost } from '../lib/format'
import { SYSTEM_ROUTE } from '../lib/routes'
import {
  SPEND_DISCLAIMER,
  todayUsageTotals,
  formatTokens,
  formatCostShort,
  type AccountsUsageSlice,
  type UsageTotals,
} from '../lib/usage-totals'
import { cn } from './ui'

/* Always-visible usage in the top bar (obj 901866): today's estimated spend
   and tokens, the same numbers as the System page headline (one shared
   computation, `todayUsageTotals`, over the same GET /api/admin/accounts).
   Clicking goes to System for the breakdown. Admins only: that endpoint is
   admin-only and install-wide, so a member never sees, or fetches, it. */

export const USAGE_CHIP_POLL_MS = 60_000

export function useTodayUsage(enabled: boolean, pollMs = USAGE_CHIP_POLL_MS): UsageTotals | null {
  const [totals, setTotals] = useState<UsageTotals | null>(null)
  const refresh = useCallback(async () => {
    try {
      const r = await api.get<AccountsUsageSlice>('/admin/accounts')
      if (r && Array.isArray(r.accounts)) setTotals(todayUsageTotals(r))
    } catch {
      /* keep the last numbers; the next tick retries */
    }
  }, [])
  useEffect(() => {
    if (!enabled) { setTotals(null); return }
    void refresh()
    const t = setInterval(() => void refresh(), pollMs)
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(t)
      window.removeEventListener('focus', onFocus)
    }
  }, [enabled, refresh, pollMs])
  return totals
}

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
  active = false,
  pollMs,
  onClick,
  className,
}: {
  enabled: boolean
  compact?: boolean
  active?: boolean
  pollMs?: number
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void
  className?: string
}) {
  const totals = useTodayUsage(enabled, pollMs)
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
        compact ? 'px-1.5' : 'px-2',
        active ? 'bg-surface-selected text-fg-0' : 'bg-surface-1 text-fg-2 hover:border-line-strong hover:bg-surface-3 hover:text-fg-0',
        className,
      )}
    >
      {/* The phone bar has no room for the icon next to the workspace switcher. */}
      {!compact && <Gauge className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />}
      {compact ? (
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
