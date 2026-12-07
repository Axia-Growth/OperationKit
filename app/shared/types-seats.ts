/**
 * Shared subscription seat pool, credential summary, usage, and failover wire types.
 *
 * Extracted from SettingsSeats.tsx / SeatUsage.tsx and server seat services (F26).
 * Re-exported from `@operationkit/shared` (types.ts).
 */

/** 'antigravity' = a Google AI Ultra / Pro subscription signed in to the agy CLI (obj 901948). */
export type SeatKind = 'claude' | 'codex' | 'grok' | 'antigravity'
export const SEAT_KINDS: readonly SeatKind[] = ['claude', 'codex', 'grok', 'antigravity']

export type SeatHealth =
  | 'healthy'
  | 'cooling_down'
  | 'needs_reconnect'
  | 'needs_admin'
  | 'credits_exhausted'
  | 'disabled'

/** setup_token = a long-lived token pasted once (no refresh). cli_login = the CLI's own login files (refresh token rotates). */
export type SeatCredentialKind = 'setup_token' | 'cli_login'

/** How the credential arrived: in-app Claude OAuth, pasted setup token, or CLI login files. */
export type SeatCredentialSource = 'oauth' | 'pasted' | 'cli_login'

export type SeatLimitState = 'healthy' | '5h' | 'weekly'

export interface SeatUsage {
  tokens_24h: number
  tokens_7d: number
  sessions_24h: number
  sessions_7d: number
  /** Rate-limit state only (see `health` on the summary for parks / disabled). */
  limit_state: SeatLimitState
  /** ISO; when the cooldown ends. null when not rate-limited. */
  limit_reset_at: string | null
  /** 0–100, one decimal. */
  limited_pct_24h: number
}

export type ProvisioningVerdict = 'under' | 'over' | 'mixed' | 'ok' | 'no_seats'

export interface ProvisioningHint {
  verdict: ProvisioningVerdict
  /** Enabled seats rate-limited more than `thresholds.limited_pct_24h` of the last 24h. */
  limited_seats: number
  /** Usable (enabled, not parked) seats with at most `thresholds.idle_sessions_24h` sessions in 24h. */
  idle_seats: number
  thresholds: { limited_pct_24h: number; idle_sessions_24h: number }
  by_kind: Array<{
    kind: SeatKind
    seats: number
    limited_seats: number
    idle_seats: number
    verdict: Exclude<ProvisioningVerdict, 'no_seats'>
  }>
  message: string
}

export interface SeatCredentialSummary {
  kind: SeatCredentialKind
  /** oauth = Sign in with Claude; pasted = pasted setup token (or older record); cli_login = CLI login files. Absent on older servers. */
  source?: SeatCredentialSource
  /** Last 4 characters at most; null when unknown or too short to show safely. */
  last4: string | null
  addedAt: string | null
  expiresAt: string | null
  expiry: 'expired' | 'expiring' | null
  /** Can a session started now use this credential (jail rules included)? Absent on older servers. */
  usable?: boolean
  /** Claude seat on a CLI login sessions cannot use — fix is Sign in with Claude. */
  needsClaudeSignIn?: boolean
}

/** Masked seat summary — the ONLY seat shape an API returns (never carries tokens or paths). */
export interface SeatSummary {
  id: string
  label: string
  kind: SeatKind
  priority: number
  enabled: boolean
  health: SeatHealth
  available: boolean
  cooldownUntil: string | null
  /** obj 901395: why it rests. 'limit' = usage limit, 'empty_turn' = a reply came back empty. Absent on older servers. */
  cooldownReason?: 'limit' | 'empty_turn' | null
  consecutiveFailures: number
  credential: SeatCredentialSummary
  sessions: { active: number; today: number }
  usageToday: { tokens: number; cost: number }
  /** Rolling 24h / 7d usage + rate-limit state; absent from older servers. */
  usage?: SeatUsage
}

/** Read-only seat pool view (agent API + MCP get_seat_pool). */
export interface SeatPoolView {
  engines: Array<{
    kind: SeatKind
    seats: number
    available: number
    cooling_down: number
    parked: number
    /** Earliest cooldown end among this engine's seats; null when none is cooling. */
    next_reset_at: string | null
  }>
  seats: Array<{ id: string; label: string; kind: SeatKind; health: SeatHealth; available: boolean; cooldown_until: string | null }>
}

export interface FailoverPolicy {
  enabled: boolean
  order: SeatKind[]
}

/** GET/PUT /api/admin/seats/failover/:workspace response. */
export interface WorkspaceFailoverPolicy extends FailoverPolicy {
  workspace: string
}

/** Outcome of probing/testing a seat credential (account-health-check.ts + POST /api/admin/seats/:id/test). */
export type SlotCheckOutcome =
  | 'healthy'        // served, was not parked
  | 'unparked'       // served (or rate-limited, which proves auth works), was parked → back in rotation
  | 'parked'         // auth failure → parked (alerted if newly parked / reason changed)
  | 'rate_limited'   // credential live but limited → rate-limit recorded
  | 'inconclusive'   // timeout / other error → state untouched
  | 'skipped'        // not a Claude rotation slot, or no credentials on disk (not set up)

export type SeatTestOutcome = SlotCheckOutcome
