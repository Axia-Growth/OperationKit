/**
 * Today's AI usage totals, shared by the System page headline and the top-bar
 * usage chip (obj 901866). One computation, so the chip can never disagree with
 * System for the same window. Source: GET /api/admin/accounts (admin only: the
 * account router's per-seat "today" counters plus the untracked in-progress
 * bucket). Not a second accounting system: nothing here stores or prices anything.
 */

/** The exact disclaimer Operator asked for (obj 900495). */
export const SPEND_DISCLAIMER =
  'Spend is estimated from public token prices. If you use subscription accounts (Claude, Codex, Grok), this reflects your token volume, not what you are billed.'

/** The fields of GET /api/admin/accounts the totals read. */
export interface AccountsUsageSlice {
  accounts: Array<{ sessionsToday: number; tokensToday: number; costToday: number }>
  untrackedToday?: { cost: number; tokens: number; sessions: number }
}

export interface UsageTotals {
  sessions: number
  tokens: number
  cost: number
}

/**
 * Headline "today" totals. They include the untracked bucket (in-progress
 * sessions not yet attributed to a slot) so they reconcile with the cost panel,
 * which sums all of today's usage.
 */
export function todayUsageTotals(data: AccountsUsageSlice | null | undefined): UsageTotals {
  const untracked = data?.untrackedToday ?? { cost: 0, tokens: 0, sessions: 0 }
  const rows = data?.accounts ?? []
  return {
    sessions: rows.reduce((s, a) => s + a.sessionsToday, 0) + untracked.sessions,
    tokens: rows.reduce((s, a) => s + a.tokensToday, 0) + untracked.tokens,
    cost: rows.reduce((s, a) => s + a.costToday, 0) + untracked.cost,
  }
}

/** "1.2M", "34.5K", "812". */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return `${tokens}`
}

/** Short dollars for the phone bar: "$0", "$4.20", "$123", "$1.2k". */
export function formatCostShort(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0'
  if (usd < 10) return `$${usd.toFixed(2)}`
  if (usd < 1000) return `$${Math.round(usd)}`
  return `$${(usd / 1000).toFixed(1)}k`
}
