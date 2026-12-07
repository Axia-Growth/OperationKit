import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { todayUsageTotals, type AccountsUsageSlice, type UsageTotals } from '../lib/usage-totals'

/* Today's usage for the chip (obj 901866). obj 902477 (F13): Layout draws the
   chip twice (desktop sidebar + phone bar, one hidden by CSS but both mounted),
   and each used to poll GET /api/admin/accounts on its own. Layout now holds
   ONE poll (`TodayUsageProvider`) and every chip under it reads it; a chip with
   no provider above it polls for itself, as before. */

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

interface SharedUsage { enabled: boolean; totals: UsageTotals | null }


const TodayUsageContext = createContext<SharedUsage | null>(null)

/** One poll for every usage chip below it. `enabled` = the person is an admin. */
export function TodayUsageProvider({ enabled, pollMs, children }: { enabled: boolean; pollMs?: number; children: ReactNode }) {
  const totals = useTodayUsage(enabled, pollMs)
  const value = useMemo(() => ({ enabled, totals }), [enabled, totals])
  return <TodayUsageContext.Provider value={value}>{children}</TodayUsageContext.Provider>
}

/** The provider's numbers, or this caller's own poll when there is no provider. */
export function useSharedTodayUsage(enabled: boolean, pollMs?: number): UsageTotals | null {
  const shared = useContext(TodayUsageContext)
  const own = useTodayUsage(enabled && shared === null, pollMs)
  if (!enabled) return null
  return shared ? shared.totals : own
}
