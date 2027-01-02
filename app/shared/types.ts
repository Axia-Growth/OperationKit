/**
 * Shared TypeScript contracts for Command Center.
 *
 * Split: core (objective/status/agent) in types-core.ts, platform surfaces in
 * types-surfaces.ts, secrets/workspaces/agent-keys/webhooks/seats/agent-chat in
 * their own types-*.ts modules, runtime (WS/session/assistant) in types-runtime.ts.
 * Type-aware workflow helpers stay in workflow.ts. This file is the package
 * entry (`@operationkit/shared`) and re-exports everything.
 */

export * from './types-core.js'
export * from './types-surfaces.js'
export * from './types-secrets.js'
export * from './types-workspaces.js'
export * from './types-agent-keys.js'
export * from './types-webhooks.js'
export * from './types-seats.js'
export * from './types-agent-chat.js'
export * from './types-runtime.js'
export * from './types-connectors.js'
export * from './types-mcp-servers.js'
export * from './types-integrations.js'
export * from './brand-color.js'
export * from './delegation.js'
export * from './plain-names.js'
export * from './full-access.js'
export * from './autonomy-ladder.js'
export * from './trust-table.js'
export * from './connector-block-reason.js'
export * from './ownership.js'
export * from './board-triage.js'
export * from './tree-status.js'
export * from './mcp-oauth.js'
export * from './spend-guard.js'
export * from './person-ask.js'
export * from './bot-work.js'
export * from './run-stop.js'
export * from './board-lanes.js'
export * from './needs-you.js'
export * from './decision-briefing.js'
export * from './decision-queue.js'
export * from './decision-rules.js'
export * from './decision-chat-action.js'
export * from './chat-card-links.js'
export * from './chat-review-tags.js'
export * from './decision-access.js'
export * from './kb-flags.js'
export * from './sessions-introspection.js'
export * from './session-command.js'
export * from './voice-input.js'
export * from './chat-reactions.js'
export * from './loops.js'
export * from './runtime-wait.js'
export * from './agent-builder.js'
export * from './text.js'

// Type-aware transitions live in `./workflow.ts` to keep this file focused on
// the data shape. Re-exported here so `@operationkit/shared` callers can get
// them without a subpath import.
export {
  isTransitionAllowed,
  allowedTransitions,
  getInitialStatus,
  DEFAULT_EFFORT_BY_TYPE,
  TYPE_LABELS,
  STRATEGY_BADGE,
  ORIGIN_BADGES,
  IN_FLIGHT_STATUSES,
  isInFlightStatus,
} from './workflow.js'
export * from './secret-entry.js'
