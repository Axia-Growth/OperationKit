/**
 * Agent builder (L-27 B4, obj 902853): the form a person fills in to create or
 * edit an agent, and the live "What it can reach" summary on the agent drawer.
 *
 * The form never shows YAML. The server turns it into the same agent file the
 * paste path writes (services/agent-builder.ts), with the same validation.
 */

/** The fields a person edits. Everything else in an agent file is kept as it is. */
export interface AgentFormFields {
  name: string
  /** The agent's ID (its folder and link). Chosen at create, never changed after. */
  slug: string
  /** Role: one line on what the agent does. */
  description: string
  /** One emoji or up to two letters. Empty = initials from the name. */
  avatar: string
  colour: AgentFormColour
  /** Plain-language instructions (the agent file's system prompt). */
  instructions: string
  /** Memory folders, relative to the knowledge base. */
  knowledge_folders: string[]
}

export const AGENT_FORM_COLOURS = ['blue', 'pink', 'green', 'amber', 'grey'] as const
export type AgentFormColour = (typeof AGENT_FORM_COLOURS)[number]

/** A problem with one field, in plain words. `field` is a key of AgentFormFields or "file". */
export interface AgentFormProblem {
  field: string
  message: string
}

/** What the edit form opens with. */
export interface AgentEditPayload {
  slug: string
  /** `builtin` = ships with the app; saving makes this install's own copy. */
  source: 'file' | 'builtin'
  form: AgentFormFields
  /** Fields the form does not show. They are written back unchanged on save. */
  kept: {
    tools: string[]
    model: string | null
    provider: string | null
    schedules: number
    version: string | null
    author: string | null
    how_to_use: boolean
    example_prompts: number
    /** Front matter fields this release does not know. Kept word for word. */
    other_fields: string[]
  }
}

export interface AgentBuilderOptions {
  workspaces: Array<{ slug: string; name: string }>
  /** Folders in the knowledge base a person can tick as memory folders. */
  folders: string[]
  /** Tools a new agent starts with. Changed later under Model and tools. */
  default_tools: string[]
}

export interface AgentSaveResult {
  slug: string
  action: 'created' | 'updated'
  warnings: AgentFormProblem[]
}

/** `text` without the dashes at its start and end. Linear time, no regular expression. */
export function trimDashes(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && text[start] === '-') start++
  while (end > start && text[end - 1] === '-') end--
  return text.slice(start, end)
}

/** Turn a display name into a suggested agent ID: "Sales Follow-up" -> "sales-follow-up". */
export function suggestAgentSlug(name: string): string {
  const dashed = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
  const head = trimDashes(dashed).slice(0, 40)
  let end = head.length
  while (end > 0 && head[end - 1] === '-') end--
  return head.slice(0, end)
}

// ── "What it can reach" ─────────────────────────────────────────────────────

/** ok = works right now; missing = set up but something blocks it; not_set = nothing set up. */
export type ReachStatus = 'ok' | 'missing' | 'not_set'

export const REACH_STATUS_LABEL: Record<ReachStatus, string> = {
  ok: 'OK',
  missing: 'Missing',
  not_set: 'Not set',
}

export interface ReachItem {
  label: string
  status: ReachStatus
  detail: string
}

export type ReachSectionKey = 'workspaces' | 'autonomy' | 'accounts' | 'mcp' | 'secrets' | 'memory'

/** Where a section is fixed: a tab of the agent drawer, or another page. */
export interface ReachFix {
  label: string
  /** A tab of the agent drawer (BotSettingsTab). */
  tab?: string
  /** A page of the app. */
  href?: string
}

export interface ReachSection {
  key: ReachSectionKey
  title: string
  status: ReachStatus
  /** One plain sentence. */
  summary: string
  items: ReachItem[]
  fix: ReachFix
}

export interface AgentReachSummary {
  slug: string
  /** The workspace the accounts, MCP tools and secrets were checked in. Null = the agent can work in none of yours. */
  workspace: string | null
  /** Workspaces the viewer can check (their own, where the agent may work). */
  workspace_options: Array<{ slug: string; name: string }>
  checked_at: string
  sections: ReachSection[]
}
