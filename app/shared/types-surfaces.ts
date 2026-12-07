/**
 * Shared platform types: corrections, changelog, planning messages, alerts,
 * auth login/token, and objective API requests — extracted from types.ts.
 *
 * Domain sections split out in F26:
 *   - types-secrets.ts     (test credentials + native scoped secrets store)
 *   - types-workspaces.ts  (resource assignments + workspace config/repos/integrations)
 *   - types-agent-keys.ts  (API keys + scoped agent keys)
 *   - types-webhooks.ts    (agent-key webhooks)
 *
 * `@operationkit/shared` resolves to types.ts, which re-exports all of them.
 */
import type {
  AgentContext,
  EffortLevel,
  ModelChoice,
  ObjectiveCategory,
  ObjectiveStatus,
  ObjectiveType,
  User,
} from './types-core.js'

// ── Human Corrections (ST5 mistake-labeling surface) ──

/**
 * A human-submitted correction: "this session got X wrong." Each active row is
 * injected as a high-priority gotcha into the next spawn's context for the same
 * objective (and sibling objectives of the same agent role in the workspace).
 */
export interface Correction {
  id: number
  objective_id: number
  session_id: string | null
  workspace: string | null
  agent_context: string | null
  label: string
  created_by: number | null
  active: boolean
  created_at: string
}

export interface CreateCorrectionRequest {
  label: string
}

// ── Stakeholder changelog (obj 937) ──

/**
 * Stakeholder-facing brief the AI reviewer produces as part of the PR audit —
 * the reviewer already drives the feature in a browser and captures screenshots,
 * so it is positioned to explain what shipped in plain English. Emitted in the
 * reviewer's `<feature_brief>` block and parsed by the state poller.
 */
export interface FeatureBrief {
  /** One-line plain-English headline a non-technical stakeholder understands. */
  headline: string
  /** 1–3 sentence plain-English description of what the feature does for users. */
  description: string
  /** How-it-works overview: the flow / what happens behind the scenes, in plain terms. */
  overview: string
  /** Whether this change is worth showing stakeholders (false for pure refactors/chores). */
  audience_worthy: boolean
}

export type ChangelogCategory = 'feature' | 'fix' | 'improvement' | 'infra'
export type ChangelogStatus = 'published' | 'draft' | 'skipped'

/**
 * One normalized "What's Shipping" entry — a merged, stakeholder-worthy PR. Fed
 * by the org-level GitHub webhook (collector), enriched from objective_reviews
 * when the PR was audited by this harness, translated into non-jargon copy.
 */
export interface ChangelogEntry {
  id: number
  repo: string
  pr_number: number
  pr_url: string
  merge_commit_sha: string | null
  platform: string
  author: string | null
  merged_at: string
  category: ChangelogCategory
  status: ChangelogStatus
  title_eng: string
  headline: string
  body_stakeholder: string
  overview: string
  feature_brief: string
  screenshots: string[]
  objective_id: number | null
  created_at: string
  updated_at: string
}

export interface PlanningMessage {
  id: number
  objective_id: number
  session_id: string | null
  role: 'user' | 'assistant' | 'system'
  content: string
  metadata: Record<string, unknown> | null
  created_at: string
}

// ── Alerts ──

export type AlertSeverity = 'normal' | 'high' | 'emergency'

export interface Alert {
  id: number
  severity: AlertSeverity
  source: string
  title: string
  message: string
  dedup_key: string | null
  url: string | null
  email_sent_at: string | null
  acked_at: string | null
  acked_by: string | null
  created_at: string
}

/** Body for POST /api/alerts (bearer-token ingest from cron / external scripts). */
export interface IngestAlertRequest {
  severity: AlertSeverity
  source: string
  title: string
  message: string
  dedup_key?: string
  url?: string
}

// ── API Request/Response ──

export interface LoginRequest {
  username: string
  password: string
}

export interface LoginResponse {
  user: User
}

/** POST /api/auth/token — JSON Bearer for agents (no cookie). */
export interface TokenResponse {
  token: string
  token_type: 'Bearer'
  expires_in: number
  user: User
}

export interface CreateObjectiveRequest {
  title: string
  description: string
  /** OPTIONAL since obj 708817 — the human create form no longer collects an
   *  agent. When absent the server resolves the workspace's primary pool agent
   *  (`default_agent_pool[0]`, else 'general'). Callers that DO send it keep
   *  their exact previous behaviour. */
  agent_context?: AgentContext
  workspace?: string
  project?: string | null
  /** Board-Project association: id of a Project row in the same workspace.
   *  When set with a parent_id, the parent's project_id is inherited if this
   *  is omitted. Rejected with 400 if the project belongs to a different workspace. */
  project_id?: number | null
  category?: ObjectiveCategory
  parent_id?: number | null
  assigned_user_id?: number | null
  assigned_user_ids?: number[]
  create_pr?: boolean
  delegate_mode?: boolean
  completion_goal?: string | null
  workflow_hint?: string | null
  effort?: EffortLevel
  model?: ModelChoice
  type?: ObjectiveType
  skip_ai_review?: boolean
  /** Associate a manual objective with a Strategy (obj 2386). Accepts the id of
   *  an is_strategy=1 objective; invalid/dangling ids degrade to inherited/null.
   *  Lets a hand-created objective (even parent_id IS NULL) show its strategy. */
  strategy_id?: number | null
  /** Explicit Strategy marker (obj 2835). A Strategy is the intentional top tier
   *  and must be opted into at creation — it is NEVER inferred from
   *  delegate_mode/parent_id. Defaults to false (is_strategy=0). */
  is_strategy?: boolean
  /** obj 64: create even when an OPEN card with the same normalized title exists in
   *  the workspace (created inside the duplicate-guard window, default 24h). Without
   *  it the server answers 409 { reason: 'duplicate_24h', existing_id }. */
  force?: boolean
  /** obj 900270: the Grok bot that owns this card (a bot name or id), or null for
   *  unowned. Optional; absent = null. Set EXPLICITLY by the filing bot — the
   *  server never infers it from the calling credential. Validated by
   *  validateOwnerBot (trimmed, max OWNER_BOT_MAX_LENGTH, safe charset) → 400. */
  owner_bot?: string | null
  /** obj 900625: hold the card out of queue auto-start. A reason string holds it;
   *  null or "" clears (true/false also accepted). An explicit start still works. */
  queue_hold?: string | boolean | null
  /** obj 900625: id of a card in the same workspace this one waits on — the queue
   *  auto-starter skips it until that card is done. null clears. */
  blocked_by?: number | null
}

export interface UpdateObjectiveRequest {
  title?: string
  description?: string
  agent_context?: AgentContext
  workspace?: string
  project?: string | null
  /** Board-Project association update. null = detach from current project.
   *  Rejected with 400 if the project belongs to a different workspace. */
  project_id?: number | null
  category?: ObjectiveCategory
  parent_id?: number | null
  assigned_user_id?: number | null
  assigned_user_ids?: number[]
  create_pr?: boolean
  delegate_mode?: boolean
  completion_goal?: string | null
  workflow_hint?: string | null
  effort?: EffortLevel
  model?: ModelChoice
  type?: ObjectiveType
  /** Per-objective opt-out from the AI Review stage. */
  skip_ai_review?: boolean
  /** Pointer into `test_credentials.slug`; null detaches any current
   *  selection so the reviewer falls back to workspace+project lookup. */
  test_cred_slug?: string | null
  /** Associate/re-associate this objective with a Strategy (obj 2386), or null
   *  to detach. Validated against is_strategy=1; invalid ids degrade to detach. */
  strategy_id?: number | null
  /** Explicit Strategy marker (obj 2835). Only changes the stored marker when
   *  supplied; NEVER re-derived from delegate_mode/parent_id on update. */
  is_strategy?: boolean
  /** Admin-only PR link override (obj 712954). pr_url must be a GitHub PR URL;
   *  pr_number, when sent, must equal the URL's number; null clears the link. */
  pr_url?: string | null
  pr_number?: number | null
  branch_name?: string | null
  /** obj 900270: set or change the owning bot. null (or "") clears it (unowned);
   *  omitted leaves it unchanged. Same validation as on create. */
  owner_bot?: string | null
  /** obj 900625: hold the card out of queue auto-start. A reason string holds it;
   *  null or "" clears (true/false also accepted). An explicit start still works. */
  queue_hold?: string | boolean | null
  /** obj 900625: id of a card in the same workspace this one waits on — the queue
   *  auto-starter skips it until that card is done. null clears. */
  blocked_by?: number | null
}

// ── Owner bot (obj 900270) ───────────────────────────────────────────────────

/** Longest owner_bot value accepted (after trimming). */
export const OWNER_BOT_MAX_LENGTH = 64
/**
 * Safe charset for owner_bot: starts with a letter or digit, then letters,
 * digits, single spaces and `_ . : @ -`. Covers a Grok bot name ("Grok: Research")
 * or an id ("grok-research", "bot_12"). No quotes, angle brackets, slashes,
 * control characters, tabs or newlines.
 */
export const OWNER_BOT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.:@-]| (?! ))*$/

/**
 * Validate an owner_bot input. `undefined` = not supplied (leave unchanged / null
 * on create). `null` or a blank string = clear (unowned). Anything else must be
 * a string that is, after trimming, 1..OWNER_BOT_MAX_LENGTH characters of the
 * safe charset.
 */
export function validateOwnerBot(raw: unknown):
  | { ok: true; value: string | null | undefined }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') return { ok: false, error: 'owner_bot must be a string or null' }
  const v = raw.trim()
  if (!v) return { ok: true, value: null }
  if (v.length > OWNER_BOT_MAX_LENGTH) return { ok: false, error: `owner_bot must be at most ${OWNER_BOT_MAX_LENGTH} characters` }
  if (!OWNER_BOT_PATTERN.test(v)) {
    return { ok: false, error: 'owner_bot may contain only letters, digits, single spaces and _ . : @ - (and must start with a letter or digit)' }
  }
  return { ok: true, value: v }
}

export interface StatusChangeRequest {
  status: ObjectiveStatus
  /** obj 64: start (queue → working) even while a same-title twin created in the
   *  duplicate-guard window is already working/ai_review. */
  force?: boolean
}

export interface ApiError {
  error: string
}
