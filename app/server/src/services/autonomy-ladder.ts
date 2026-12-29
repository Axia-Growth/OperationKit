// ── The Autonomy Ladder: one name for four existing switches (obj 902855) ──
//
// shared/autonomy-ladder.ts holds the level table. This file READS the four
// switches for one agent in one workspace, and APPLIES a level by calling the
// same service functions the switches' own panels call:
//
//   scheduled wakes       → setHighAgency          (agent-chat/high-agency.ts)
//   Full access           → setFullAccess          (agent-chat/bot-full-access.ts)
//   Full Auto             → setBotFullAuto         (full-auto.ts)
//   Approve on my behalf  → createGrant/revokeGrant (delegated-approvals.ts)
//
// So every check and every audit row of those functions applies unchanged, and
// a level can never do what an admin could not already do switch by switch.
// Nothing here stores a level, grants a secret, connects an account, or touches
// billing, keys, DNS, deploy or merge RULES. The caller (the route) has already
// checked: an admin signed in in the browser.
import {
  AUTONOMY_LEVELS,
  DELEGATION_MAX_DAYS,
  autonomyLevelOf,
  autonomyPlan,
  isAutonomyLevel,
  type AutonomyChange,
  type AutonomyGrantInfo,
  type AutonomyLevel,
  type AutonomySwitchState,
  type AutonomyView,
} from '@operationkit/shared'
import { getDb } from '../db/index.js'
import type { ChatAgent } from './agent-chat/agent-defs.js'
import { fullAccessActive, getFullAccess, setFullAccess } from './agent-chat/bot-full-access.js'
import { botGrantedWorkspace, botMayUseWorkspace, getBotWorkspaceAccess } from './agent-chat/bot-workspaces.js'
import { getHighAgency, setHighAgency } from './agent-chat/high-agency.js'
import { chatBotIdentity } from './bots/register-chat-bot.js'
import { createGrant, parseExpiry, revokeGrant, sqliteUtc } from './delegated-approvals.js'
import { activeMergeGrants, isFullAutoOn, setBotFullAuto } from './full-auto.js'
import { listWorkspaces } from './workspaces.js'

export class AutonomyError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

const WS_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/
const slugOf = (v: unknown): string => String(v ?? '').trim().toLowerCase()

interface ActiveGrantRow {
  id: number
  bot_name: string
  agent_slug: string | null
  allow_merge: number
  allow_prod_migration: number
  allow_deploy: number
  standing_merge: number | null
  expires_at: string
  granted_by: string | null
}

/** Every unrevoked, unexpired grant this agent holds in this workspace, whoever gave it. */
function activeGrants(agent: Pick<ChatAgent, 'slug' | 'name' | 'file_name'>, workspace: string, now: Date): ActiveGrantRow[] {
  const db = getDb()
  let botName: string | null = null
  try { botName = chatBotIdentity(agent, db)?.bot.id ?? null } catch { botName = null }
  try {
    return db
      .prepare(
        `SELECT g.id, g.bot_name, g.agent_slug, g.allow_merge, g.allow_prod_migration, g.allow_deploy, g.standing_merge, g.expires_at, u.username AS granted_by
           FROM delegation_grants g LEFT JOIN users u ON u.id = g.granting_user_id
          WHERE g.workspace = ? AND g.revoked_at IS NULL AND g.expires_at > ?
            AND (lower(coalesce(g.agent_slug, '')) = ? OR g.bot_name = ?)
          ORDER BY g.id`,
      )
      .all(workspace, sqliteUtc(now), slugOf(agent.slug), botName ?? '\u0000') as ActiveGrantRow[]
  } catch {
    return []
  }
}

function grantActions(g: ActiveGrantRow): string[] {
  return [
    ...(Number(g.allow_merge) === 1 ? ['merge'] : []),
    ...(Number(g.allow_prod_migration) === 1 ? ['prod_migration'] : []),
    ...(Number(g.allow_deploy) === 1 ? ['deploy'] : []),
  ]
}

/**
 * The four switches, read from the same functions the runtime reads:
 * `fullAccessActive`, `isFullAutoOn`, and the grant list Full Auto and the
 * standing merge use (`activeMergeGrants`: unexpired, unrevoked, grantor still
 * an admin, keyed on the agent's slug). Each read fails CLOSED to "off".
 */
export function autonomySwitchState(agent: Pick<ChatAgent, 'slug' | 'name' | 'file_name'>, workspace: string, now = new Date()): AutonomySwitchState {
  const db = getDb()
  let wakes = false
  try {
    const ha = getHighAgency(agent.slug)
    wakes = ha.enabled && ha.workspace === workspace
  } catch { wakes = false }
  const slug = slugOf(agent.slug)
  const approve = activeMergeGrants(db, workspace, now).some(g => slugOf(g.agent_slug) === slug)
  const others = activeGrants(agent, workspace, now).some(g => Number(g.allow_merge) !== 1)
  return {
    scheduled_wakes: wakes,
    full_access: fullAccessActive(agent.slug, workspace, now),
    full_auto: isFullAutoOn(db, workspace, slug),
    approve_on_my_behalf: approve,
    other_approvals: others,
  }
}

/** The workspaces the ladder can be opened for: the agent's own explicit list. */
export function autonomyWorkspaces(slug: string): string[] {
  const access = getBotWorkspaceAccess(slug)
  if (access.mode === 'restricted') return [...access.workspaces].sort()
  try { return listWorkspaces().map(w => w.slug).sort() } catch { return [] }
}

/** Why a level cannot be chosen right now, in plain words, or null. Mirrors the checks the switch functions make. */
function blockedReason(agent: Pick<ChatAgent, 'slug' | 'name' | 'file_name'>, workspace: string, changes: AutonomyChange[]): string | null {
  const turnsOn = (s: AutonomyChange['switch']) => changes.some(c => c.switch === s && c.to)
  if (!botMayUseWorkspace(agent.slug, workspace) && changes.some(c => c.to)) {
    return `${agent.name} may not work in ${workspace}. Add the workspace under Workspaces first.`
  }
  if (turnsOn('scheduled_wakes')) {
    const ha = getHighAgency(agent.slug)
    if (ha.enabled && ha.workspace && ha.workspace !== workspace) {
      return `${agent.name} already wakes on a schedule in ${ha.workspace}, and an agent wakes in one workspace. Move its wakes here first (Fine tune, Scheduled wakes), or pick this level in ${ha.workspace}.`
    }
  }
  if (turnsOn('full_access')) {
    if (getBotWorkspaceAccess(agent.slug).mode !== 'restricted' || !botGrantedWorkspace(agent.slug, workspace)) {
      return `${agent.name} has no workspace list yet, or ${workspace} is not on it. Give it the workspace under Workspaces first: Full access only works in a workspace the agent was given by name.`
    }
  }
  if (turnsOn('approve_on_my_behalf')) {
    let registered = false
    try { registered = !!chatBotIdentity(agent, getDb())?.bot } catch { registered = false }
    if (!registered) return `${agent.name} is not registered as an agent that can hold approvals yet. Register it under Fine tune, Approve on my behalf.`
  }
  return null
}

export function autonomyView(agent: ChatAgent, workspaceRaw: unknown, canManage: boolean, now = new Date()): AutonomyView {
  const workspaces = autonomyWorkspaces(agent.slug)
  const workspace = typeof workspaceRaw === 'string' && workspaceRaw.trim() ? workspaceRaw.trim() : workspaces[0] ?? null
  const off: AutonomySwitchState = { scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false }
  const none = () => ({ changes: [] as AutonomyChange[], blocked: 'Give this agent a workspace first.' as string | null, needs_grant_expiry: false })
  const noPlans: AutonomyView['plans'] = { ask_first: none(), work_autonomously: none(), auto_ship: none() }
  if (!workspace) {
    return { slug: agent.slug, workspace: null, workspaces, level: 'custom', switches: off, can_manage: canManage, detail: { wakes_workspace: null, wakes_level: null, full_access_expires_at: null, grants: [] }, plans: noPlans, grant_max_days: DELEGATION_MAX_DAYS }
  }
  if (!WS_SLUG.test(workspace) || !workspaces.includes(workspace)) throw new AutonomyError(404, 'workspace_not_found', `${agent.name} has no access to the workspace '${workspace}'.`)
  const switches = autonomySwitchState(agent, workspace, now)
  const ha = getHighAgency(agent.slug)
  const grants: AutonomyGrantInfo[] = activeGrants(agent, workspace, now).map(g => ({
    id: g.id,
    granted_by: g.granted_by,
    expires_at: g.expires_at,
    actions: grantActions(g),
    standing_merge: Number(g.standing_merge ?? 0) === 1,
  }))
  const plans = {} as AutonomyView['plans']
  for (const level of AUTONOMY_LEVELS) {
    const changes = autonomyPlan(level, switches)
    plans[level] = {
      changes,
      blocked: blockedReason(agent, workspace, changes),
      needs_grant_expiry: changes.some(c => c.switch === 'approve_on_my_behalf' && c.to),
    }
  }
  return {
    slug: agent.slug,
    workspace,
    workspaces,
    level: autonomyLevelOf(switches),
    switches,
    can_manage: canManage,
    detail: {
      wakes_workspace: ha.enabled ? ha.workspace : null,
      wakes_level: ha.enabled ? ha.level : null,
      full_access_expires_at: switches.full_access ? getFullAccess(agent.slug, workspace, now).expires_at : null,
      grants,
    },
    plans,
    grant_max_days: DELEGATION_MAX_DAYS,
  }
}

export interface ApplyAutonomyResult {
  workspace: string
  level: AutonomyLevel
  before: AutonomySwitchState
  after: AutonomySwitchState
  applied: AutonomyChange[]
  /** Grants ended by this change (ids), and the one created (id), if any. */
  grants_revoked: number[]
  grant_created: number | null
}

/**
 * Set the four switches to what `level` stands for, in this ONE workspace.
 *
 * Everything that could refuse is checked BEFORE the first write; the writes
 * then run switch-offs first, so a failure half way has only narrowed. A switch
 * that already has the wanted value is not rewritten (its expiry, wake level
 * and grant terms stay as they are).
 */
export function applyAutonomyLevel(
  agent: ChatAgent,
  workspaceRaw: unknown,
  levelRaw: unknown,
  actor: { id: number; username: string },
  opts: { grantExpiresAt?: unknown; now?: Date } = {},
): ApplyAutonomyResult {
  const now = opts.now ?? new Date()
  if (!isAutonomyLevel(levelRaw)) throw new AutonomyError(400, 'level_invalid', `level must be one of: ${AUTONOMY_LEVELS.join(', ')}.`)
  const level = levelRaw
  const workspace = typeof workspaceRaw === 'string' ? workspaceRaw.trim() : ''
  if (!WS_SLUG.test(workspace)) throw new AutonomyError(400, 'workspace_required', 'workspace is required.')
  if (!autonomyWorkspaces(agent.slug).includes(workspace)) throw new AutonomyError(404, 'workspace_not_found', `${agent.name} has no access to the workspace '${workspace}'.`)

  const db = getDb()
  const before = autonomySwitchState(agent, workspace, now)
  const plan = autonomyPlan(level, before)
  const blocked = blockedReason(agent, workspace, plan)
  if (blocked) throw new AutonomyError(409, 'level_blocked', blocked)

  // An approval grant always ends: the admin names the date. Checked before any write.
  const needsGrant = plan.some(c => c.switch === 'approve_on_my_behalf' && c.to)
  let grantExpiry: string | null = null
  if (needsGrant) {
    if (typeof opts.grantExpiresAt !== 'string' || !opts.grantExpiresAt.trim()) {
      throw new AutonomyError(400, 'grant_expiry_required', 'Pick the date the merge approval ends. Every approval on your behalf has an end date.')
    }
    parseExpiry(opts.grantExpiresAt, now) // throws DelegationError (400) on a bad date
    grantExpiry = opts.grantExpiresAt
  }
  const identity = needsGrant ? chatBotIdentity(agent, db) : null

  const result: ApplyAutonomyResult = { workspace, level, before, after: before, applied: [], grants_revoked: [], grant_created: null }
  const revoke = (keep: (g: ActiveGrantRow) => boolean) => {
    for (const g of activeGrants(agent, workspace, now)) {
      if (keep(g)) continue
      if (revokeGrant(db, g.id, g.bot_name, actor.username, now).changed) result.grants_revoked.push(g.id)
    }
  }
  for (const change of plan) {
    switch (change.switch) {
      case 'other_approvals':
        revoke(g => Number(g.allow_merge) === 1) // ends only the grants with no merge
        break
      case 'approve_on_my_behalf':
        if (!change.to) revoke(g => Number(g.allow_merge) !== 1) // ends every grant that covers merge
        else {
          const grant = createGrant(db, {
            grantor: actor,
            botName: identity!.bot.id,
            agentSlug: agent.slug,
            workspace,
            actions: ['merge'],
            expiresAt: grantExpiry,
            standingMerge: false, // Full Auto, set by this same level, is what lets it merge without asking
            allowedWorkspaces: [workspace],
            now,
          })
          result.grant_created = grant.id
        }
        break
      case 'full_auto':
        setBotFullAuto(db, { workspace, slug: agent.slug, enabled: change.to, actor: actor.username, userId: actor.id, now })
        break
      case 'full_access':
        setFullAccess(agent.slug, workspace, { enabled: change.to }, actor, now)
        break
      case 'scheduled_wakes':
        setHighAgency(agent, change.to ? { enabled: true, workspace } : { enabled: false }, actor)
        break
    }
    result.applied.push(change)
  }
  result.after = autonomySwitchState(agent, workspace, now)
  return result
}
