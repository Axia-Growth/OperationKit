/**
 * Shared API-key and scoped agent-key wire types and constants.
 *
 * Extracted from types-surfaces.ts (F26). Re-exported from `@operationkit/shared` (types.ts).
 */

/** GET /api/auth/api-key — whether Settings has minted a key. Never the secret. */
export interface ApiKeySummary {
  configured: boolean
  last4: string | null
  created_at: string | null
}

/** POST /api/auth/api-key — plaintext shown once. */
export interface ApiKeyIssued {
  token: string
  last4: string
  created_at: string
}

// ── Agent API keys (obj 714090) ──────────────────────────────────────────────
// Named, scoped, multi-key principals so each Grok Bot is its own
// least-privilege identity instead of a copy of the user's whole account.
// The legacy single users.api_token_hash key above keeps full access.

/** Every scope an agent key can carry. Order is the display order. */
export const AGENT_SCOPES = [
  'board:read',
  'board:write',
  'board:start',
  'board:cancel',
  'board:done',
  'board:delete',
  'vault:read',
  'vault:write',
  'board:secrets_request',
  'secrets:use',
  'agents:admin',
  'board:decide',
  'agents:chat',
] as const
export type AgentScope = (typeof AGENT_SCOPES)[number]

/** New-key default: everything except the human signatures (done, delete). */
export const DEFAULT_AGENT_SCOPES: AgentScope[] = [
  'board:read',
  'board:write',
  'board:start',
  'board:cancel',
  'vault:read',
  'vault:write',
]

export const AGENT_SCOPE_DESCRIPTIONS: Record<AgentScope, string> = {
  'board:read': 'List, search and read cards and threads',
  'board:write': 'Create, edit, message and stop cards',
  'board:start': 'Start a card (status → working, approve plan)',
  // obj 718417: cancel split out of done so a bot can retire a duplicate
  // without holding Operator's signature.
  'board:cancel': 'Retire a card (status → cancelled), e.g. a duplicate',
  'board:done': 'Sign off a card (status → done)',
  'board:delete': 'Delete cards',
  'vault:read': 'Search and read the second-brain vault',
  'vault:write': 'Write vault markdown files',
  // obj 719065: write-only. Never in the default set — Operator grants it per key.
  'board:secrets_request': 'Relay a card\'s secret request: mint a one-time, write-only upload link (never reads a value)',
  // obj 900749: use-without-reveal. Never in the default set — granted per key.
  // The key names a secret in an outbound HTTPS call; the broker injects the
  // value server-side, only to hosts that secret's bot-access policy allows, and
  // redacts the reply. No route on this scope returns a value.
  'secrets:use': 'Use named secrets in outbound HTTPS calls via the broker (injected server-side, never returned)',
  // obj 902337: never in the default set, never granted by a migration. Only
  // useful when the key's person is an install admin. It changes a bot's High
  // Agency on/off, level and filing — never its workspace, permissions,
  // secrets, repo rights or Full access, and never Wake now.
  'agents:admin': 'Lets this key turn bots\' self-directed wakes on, off and change their level (High Agency). Works only for an admin\'s key.',
  // obj 902336: a decision is the person's signature. Never in the default set,
  // never granted by a migration: a person ticks it per key in Settings.
  'board:decide': 'Lets this key answer decisions as you (Needs you). Each answer must quote what you said, and is recorded as this key',
  // obj 903028 (multiplayer phase 7): never in the default set. Messages a chat
  // agent you may use, as you; shown to the agent as your tool, never your own words.
  'agents:chat': 'Lets this key message chat agents you can use and read the threads it started. The agent sees it as your tool, never as you, and it can never approve anything',
}

/**
 * The plain name of each scope (obj 904933): what Settings and the consent page
 * show instead of the raw code. The raw scope stays in a tooltip. The type
 * makes a new scope without a name a compile error, and plain-names.test.ts
 * fails on one too.
 */
export const AGENT_SCOPE_NAMES: Record<AgentScope, string> = {
  'board:read': 'Read cards',
  'board:write': 'Create and edit cards',
  'board:start': 'Start work on cards',
  'board:cancel': 'Retire cards',
  'board:done': 'Mark cards done',
  'board:delete': 'Delete cards',
  'vault:read': 'Read Context',
  'vault:write': 'Write to Context',
  'board:secrets_request': 'Ask for a secret on a card',
  'secrets:use': 'Use saved secrets in outside calls',
  'agents:admin': 'Turn bots\' own wakes on and off',
  'board:decide': 'Answer decisions as you',
  'agents:chat': 'Message your chat agents for you',
}

/**
 * The plain name of a scope, or the raw text when the scope is not one this
 * build knows (an older or newer server), so nothing is ever hidden.
 */
export function plainScopeName(scope: string): string {
  return Object.prototype.hasOwnProperty.call(AGENT_SCOPE_NAMES, scope)
    ? AGENT_SCOPE_NAMES[scope as AgentScope]
    : scope
}

/**
 * obj 902336: scopes that act AS the person. Shown with a plain-language
 * warning in Settings → Agent keys. Never in DEFAULT_AGENT_SCOPES.
 */
export const AGENT_SCOPE_WARNINGS: Partial<Record<AgentScope, string>> = {
  'board:decide': 'Lets this key answer decisions as you. Only tick it for an assistant you trust to quote your instruction every time.',
  'agents:chat': 'Lets this key talk to your chat agents for you. Teammates on a Team agent see it as your tool. Only tick it for an assistant you trust.',
}

/**
 * Scopes a new key never gets unless someone ticks them, and that Settings
 * marks with a warning (obj 902337). agents:admin changes how bots run on
 * their own, so it is called out next to the human signatures.
 */
export const BOT_CONTROL_SCOPES: AgentScope[] = ['agents:admin']

/**
 * Legacy marker in `AgentApiKeySummary.connectors`: this key predates the
 * allow-list and was migrated to its previous behaviour (every connector its
 * owner has). Settings shows it as a prompt to narrow the key.
 */
export const LEGACY_ALL_CONNECTORS = '*'

/**
 * Marker in a key's `connectors` list meaning "inherit whatever connected
 * accounts my owner is authorised to use" (obj 900303).
 *
 * It is a MODE, not a connector id: it may only appear on its own, and the
 * server rejects a list that mixes it with ids.
 *
 * It is NOT a widening of the owner. A key in inherit mode simply stops
 * narrowing its owner; every owner-level test still runs on each use — the
 * connection must belong to the key's owner, the owner's per-connector
 * agent/workspace rules still apply, and work delegated by somebody else still
 * needs the owner's opt-in. Disconnect or revoke the connection and an
 * inheriting key loses it on the next use, with no key edit.
 *
 * Deliberately distinct from `LEGACY_ALL_CONNECTORS`: `'*'` is a frozen snapshot
 * written once by a migration so pre-allow-list keys kept working, and Settings
 * nags you to narrow it. `'owner'` is a live, chosen mode.
 *
 * It says nothing about agent scopes: an inheriting key still only does what its
 * scopes allow, and still never gets board:done / board:delete by default.
 * It says nothing about Secrets either — those are a separate store.
 */
export const INHERIT_OWNER_CONNECTORS = 'owner'

/**
 * What a brand-new key gets when the caller says nothing about connectors.
 * Existing keys are NEVER rewritten to this — see db/schema/agent-keys.ts.
 */
export const DEFAULT_NEW_KEY_CONNECTORS: readonly string[] = [INHERIT_OWNER_CONNECTORS]

/** GET /api/auth/agent-keys row. Never carries the secret. */
export interface AgentApiKeySummary {
  id: number
  label: string
  last4: string
  scopes: AgentScope[]
  /** null = every workspace the owning user can see. */
  workspaces: string[] | null
  /**
   * Connector ids this key may use, and only ever its OWNER's copy of them.
   * null or empty = explicitly none (deny-all).
   * `['owner']` = inherit the owner's authorised connectors — the default for a
   * key created after obj 900303 (see INHERIT_OWNER_CONNECTORS).
   * `['*']` = the migrated legacy keys (see LEGACY_ALL_CONNECTORS).
   */
  connectors: string[] | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/** POST /api/auth/agent-keys — plaintext shown once. */
export interface AgentApiKeyIssued extends AgentApiKeySummary {
  token: string
}

export interface CreateAgentApiKeyRequest {
  label: string
  scopes?: AgentScope[]
  workspaces?: string[] | null
  /**
   * Connector ids the key may use.
   * OMITTED = `['owner']`: inherit the owner's authorised connectors (obj 900303).
   * `null` or `[]` = explicitly none. An explicit list = exactly those ids.
   */
  connectors?: string[] | null
}

/** PATCH /api/auth/agent-keys/:id — the owner or an admin narrowing a key. */
export interface UpdateAgentApiKeyRequest {
  connectors?: string[] | null
}

/** GET /api/auth/me `api_key` block when the caller authenticated with a key. */
export interface ApiKeyIdentity {
  kind: 'agent' | 'legacy'
  id: number | null
  label: string
  scopes: AgentScope[]
  workspaces: string[] | null
  /**
   * Connector ids this key may use — always only the KEY OWNER's own
   * connections. `['*']` on the legacy full-access key, which is the owner
   * themselves. Never a credential, only ids.
   */
  connectors: string[]
}
