/**
 * Shared agent-key webhook wire types and constants (obj 719278).
 *
 * Extracted from types-surfaces.ts (F26). Re-exported from `@operationkit/shared` (types.ts).
 */

/** Event types an agent key's webhook can be sent. One per card change. */
export const AGENT_WEBHOOK_EVENTS = [
  'created',
  'working',
  'pr_opened',
  'ai_review',
  'entered_review',
  'needs_secret',
  'failed',
  'stalled',
  'done',
  'cancelled',
  'merged',
  'pr_closed',
  'status_changed',
  'needs_agent',
] as const
export type AgentWebhookEvent = (typeof AGENT_WEBHOOK_EVENTS)[number]

/** What a new webhook subscribes to until the owner changes it. */
export const DEFAULT_AGENT_WEBHOOK_EVENTS: AgentWebhookEvent[] = [
  'pr_opened',
  'ai_review',
  'entered_review',
  'needs_secret',
  'failed',
  'stalled',
  'done',
]

export const AGENT_WEBHOOK_EVENT_DESCRIPTIONS: Record<AgentWebhookEvent, string> = {
  created: 'Card created',
  working: 'A session started (status → working)',
  pr_opened: 'A PR was linked to the card',
  ai_review: 'AI review passed (payload carries the verdict)',
  entered_review: 'Moved to Needs You (review)',
  needs_secret: 'The worker asked for a secret',
  failed: 'AI review failed',
  stalled: 'Blocked: backstop parked it, or a blocker was raised',
  done: 'Signed off (status → done)',
  cancelled: 'Cancelled',
  merged: 'Its PR merged',
  pr_closed: 'Its PR closed without merging',
  status_changed: 'Any other status move (queue, planning, ai_review)',
  needs_agent: 'The card needs its agent — blocked, failed review, waiting on a Operator decision, or (obj 900309) it COMPLETED: a card that went straight to done without passing through review, or its PR merged. Once per card need and at most once per completion, never per status move. Payload carries owner_bot',
}

/**
 * Why a card needs its agent.
 *
 * The first four are OPEN-card needs (most urgent first), mirroring get_attention's
 * kinds minus the time-based `stuck`. They drive the escalation ladder recorded in
 * agent_webhook_card_need_state.
 *
 * obj 900309 adds two TERMINAL, actionable completion kinds. They are deliberately NOT
 * part of that ladder — a finished card has no more-urgent successor, and classifyNeed()
 * returns null for a terminal card, which CLEARS the ladder. They are deduped instead by
 * a stable per-card event_id, so a card wakes its owner at most once per completion for
 * the card's whole life:
 *   - `completed`  — the card reached `done` WITHOUT passing through `review`. That is the
 *     reviewer-PASS auto-route a child card takes (mustRouteToHumanReview() is false when
 *     parent_id is set), which is exactly the path that used to finish silently. A
 *     top-level card Operator signs off in `review` already woke its owner with the `review`
 *     need, so it never gets a second wake — Operator's human-done semantics are unchanged.
 *   - `pr_merged`  — the card's PR merged, i.e. the deliverable actually shipped.
 */
export type AgentNeedKind = 'needs_secret' | 'stalled' | 'failed_review' | 'blocked' | 'review' | 'completed' | 'pr_merged'
/** The pilot's three buckets: blocked · waiting on the agent · a Grok-only action (a Operator decision). */
export type AgentNeedCategory = 'blocked' | 'waiting_on_agent' | 'mike_decision' | 'completed'

export interface AgentNeed {
  kind: AgentNeedKind
  category: AgentNeedCategory
  /** One line built from card state only — never the description, a transcript, or a secret value. */
  why: string
}

/** The JSON body POSTed to a webhook. No secret values, no transcript text. */
export interface AgentWebhookPayload {
  /** Stable per (card change, key) — use it to dedupe retries. */
  event_id: string
  event: AgentWebhookEvent
  test?: boolean
  objective: {
    id: number
    workspace: string | null
    title: string | null
    status: string | null
    pr_url: string | null
    url: string
  }
  /** Present on status moves. */
  from_status?: string
  /** Present on ai_review / failed / stalled-from-review. */
  verdict?: string
  /** event `needs_agent` only: why the card needs the agent. */
  need?: AgentNeed
  /** event `needs_agent` only: short status, e.g. "review · AI review fail". */
  status_summary?: string
  /**
   * obj 900270: the card's owner_bot — the Grok bot the filer named as owner — or
   * null when the card is unowned. Present on every card event from this build on
   * (always on `needs_agent`, so a router can tell "unowned" from "old sender").
   * Never inferred from the agent key.
   */
  owner_bot?: string | null
  /** event `needs_agent` only: one line a Bot can act on without parsing ("Card #12 (example) needs General: …"). */
  summary?: string
  occurred_at: string
  sent_at: string
  agent_key: { id: number; label: string }
}

/** GET /api/auth/agent-keys/:id/webhook. The sender key itself is never returned. */
export interface AgentWebhookConfig {
  key_id: number
  url: string
  header_name: string
  header_prefix: string
  events: AgentWebhookEvent[]
  enabled: boolean
  /** true once a sender key is stored in Secrets (value never returned). */
  has_secret: boolean
  secret_name: string
  created_at: string
  updated_at: string
  /**
   * Present ONLY in the response to a save that requested `generate_secret: true` —
   * the server-generated sender key, shown exactly once. Never returned again,
   * including on a later GET of this same webhook.
   */
  generated_secret?: string
}

export interface AgentWebhookDelivery {
  id: number
  event_id: string
  event: AgentWebhookEvent
  objective_id: number | null
  status: 'pending' | 'delivered' | 'failed'
  attempts: number
  last_status_code: number | null
  last_error: string | null
  next_attempt_at: string | null
  created_at: string
  delivered_at: string | null
}
