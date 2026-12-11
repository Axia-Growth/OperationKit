/**
 * The Autonomy Ladder (obj 902855, L-27 B5 with C6 option A) — shared so the
 * agent drawer and the server can never disagree about what a level means.
 *
 * A level is NOT a new permission and is NOT stored anywhere. It is a NAME for
 * one exact combination of four switches that already existed, read per agent
 * per workspace:
 *
 *   scheduled_wakes      High Agency on, with its wakes landing in this workspace
 *   full_access          Full access on (and counting) in this workspace
 *   full_auto            Full Auto on for this agent in this workspace
 *   approve_on_my_behalf an active "Approve on my behalf" grant that covers merge here
 *
 *   level               wakes  full access  full auto  approve
 *   ask_first             off      off         off       off
 *   work_autonomously     on       on          off       off
 *   auto_ship             on       on          on        on
 *
 * Any other combination is `custom`: the drawer shows the four switches as they
 * are and changes nothing. Because the level is DERIVED from the switches at
 * read time, an existing install needs no mapping step: every agent shows the
 * level its switches already spell, and nothing is widened (the tests walk all
 * combinations and assert the plan for an agent's own level is empty).
 *
 * Choosing a level sets exactly those four switches through the same service
 * functions their own panels call, with the same checks and audit rows. Secret
 * access and connected accounts are separate and are never part of a level.
 */

export const AUTONOMY_LEVELS = ['ask_first', 'work_autonomously', 'auto_ship'] as const
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number]
export type AutonomyLevelOrCustom = AutonomyLevel | 'custom'

export const AUTONOMY_SWITCHES = ['scheduled_wakes', 'full_access', 'full_auto', 'approve_on_my_behalf'] as const
export type AutonomySwitch = (typeof AUTONOMY_SWITCHES)[number]

/** The four switches of one agent in one workspace, plus the one fact that never fits a level. */
export interface AutonomySwitchState extends Record<AutonomySwitch, boolean> {
  /**
   * An active grant here that approves a production migration or a deploy but
   * NOT a merge. No level includes it, so it always reads as `custom`.
   */
  other_approvals: boolean
}

export function isAutonomyLevel(raw: unknown): raw is AutonomyLevel {
  return typeof raw === 'string' && (AUTONOMY_LEVELS as readonly string[]).includes(raw)
}

/** The exact switches each level stands for. The one table; nothing else decides it. */
export const AUTONOMY_LEVEL_SWITCHES: Record<AutonomyLevel, Record<AutonomySwitch, boolean>> = {
  ask_first: { scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false },
  work_autonomously: { scheduled_wakes: true, full_access: true, full_auto: false, approve_on_my_behalf: false },
  auto_ship: { scheduled_wakes: true, full_access: true, full_auto: true, approve_on_my_behalf: true },
}

/** Which level these switches spell, or `custom` when they match none exactly. */
export function autonomyLevelOf(state: AutonomySwitchState): AutonomyLevelOrCustom {
  if (state.other_approvals) return 'custom'
  for (const level of AUTONOMY_LEVELS) {
    const want = AUTONOMY_LEVEL_SWITCHES[level]
    if (AUTONOMY_SWITCHES.every(s => want[s] === state[s])) return level
  }
  return 'custom'
}

export interface AutonomyChange {
  switch: AutonomySwitch | 'other_approvals'
  /** What the switch becomes. `other_approvals` only ever goes to false (its grants are ended). */
  to: boolean
}

/**
 * What choosing `level` would change, given the switches now. Empty when the
 * agent is already exactly on that level. A switch that already has the wanted
 * value is never listed (so never rewritten). Switch-offs come first, so a
 * change that fails half way has only ever narrowed.
 */
export function autonomyPlan(level: AutonomyLevel, state: AutonomySwitchState): AutonomyChange[] {
  const want = AUTONOMY_LEVEL_SWITCHES[level]
  const out: AutonomyChange[] = []
  if (state.other_approvals) out.push({ switch: 'other_approvals', to: false })
  for (const s of [...AUTONOMY_SWITCHES].reverse()) if (state[s] && !want[s]) out.push({ switch: s, to: false })
  for (const s of AUTONOMY_SWITCHES) if (!state[s] && want[s]) out.push({ switch: s, to: true })
  return out
}

export const AUTONOMY_LEVEL_LABELS: Record<AutonomyLevelOrCustom, string> = {
  ask_first: 'Ask first',
  work_autonomously: 'Work autonomously',
  auto_ship: 'Auto-ship routine work',
  custom: 'Custom',
}

/** One plain sentence per level, as the drawer shows it. */
export const AUTONOMY_LEVEL_HELP: Record<AutonomyLevelOrCustom, string> = {
  ask_first: 'Chats, drafts, researches and proposes work. It only works when you ask, and only on its own cards.',
  work_autonomously: 'Wakes on a schedule and keeps work moving on any card in this workspace. It still asks before it merges, deploys, spends money or emails people.',
  auto_ship: 'Everything in Work autonomously, and it merges its own finished work once the AI review passed and the checks are green. Merged is not deployed: a deploy is still yours.',
  custom: 'The switches below do not match one level. Nothing changes until you pick a level or change a switch.',
}

export const AUTONOMY_SWITCH_LABELS: Record<AutonomySwitch | 'other_approvals', string> = {
  scheduled_wakes: 'Scheduled wakes (High Agency)',
  full_access: 'Full access to this workspace',
  full_auto: 'Full Auto',
  approve_on_my_behalf: 'Approve merges on my behalf',
  other_approvals: 'Other approvals on my behalf (production migration or deploy)',
}

/** What every level leaves out, shown under the ladder so nobody has to guess. */
export const AUTONOMY_NEVER_INCLUDED: readonly string[] = [
  'Secrets and connected accounts: they have their own switches.',
  'Creating or revoking keys, DNS and Cloudflare Access: no level includes them.',
  'Billing: its own switch under Full access, off by default.',
  'Deploys and production migrations: they keep their own approvals.',
]

/** One active grant as the ladder lists it. Names and dates only. */
export interface AutonomyGrantInfo {
  id: number
  granted_by: string | null
  expires_at: string
  actions: string[]
  standing_merge: boolean
}

/** `GET /api/agent-chat/agents/:slug/autonomy`. */
export interface AutonomyView {
  slug: string
  workspace: string | null
  /** Workspaces the ladder can be opened for (the agent's own list). */
  workspaces: string[]
  level: AutonomyLevelOrCustom
  switches: AutonomySwitchState
  /** True when this request may change a level: an admin signed in in the browser. */
  can_manage: boolean
  detail: {
    /** Where High Agency wakes land now (null = off). An agent wakes in ONE workspace. */
    wakes_workspace: string | null
    wakes_level: number | null
    full_access_expires_at: string | null
    grants: AutonomyGrantInfo[]
  }
  /** For each level: what choosing it would change, and why it cannot be chosen (if so). */
  plans: Record<AutonomyLevel, { changes: AutonomyChange[]; blocked: string | null; needs_grant_expiry: boolean }>
  /** The longest an approval grant may run, in days (for the expiry picker). */
  grant_max_days: number
}

/** The secret access switch beside the ladder (`secrets` on the autonomy responses). Counts only. */
export interface AutonomySecretsInfo {
  switch: { enabled: boolean; is_default: boolean; updated_by: string | null; updated_at: string | null }
  usable_count: number
  total: number
}

/** `GET /api/agent-chat/agents/:slug/autonomy` and the PUT answer. */
export interface AutonomyResponse {
  autonomy: AutonomyView
  secrets: AutonomySecretsInfo | null
}
