/**
 * Who may use a chat agent, and at what level (obj 903016, spec §5).
 *
 * The ONE function is `agentLevel(slug, userId)`. Every later multiplayer path
 * (routes under /api/agent-chat/agents/:slug/*, the MCP inbound tools, approvals)
 * asks it; none decides on its own. Phase 1 adds it and the ownership writes; no
 * route calls it yet.
 *
 * Kill switch: `settings.multiplayer_agents_enabled`. Anything but exactly '1'
 * (no row, '0', junk, unreadable) = OFF, and then `agentLevel` answers 'owner'
 * for every signed-in person — exactly today's behaviour, where everyone has
 * their own private chat with every agent.
 *
 * With the switch ON:
 *   - Private agent: its owner = 'owner'; everyone else 'none' (install admins
 *     too: they never read a Private agent's chats, spec §12 item 1).
 *   - Team agent: owner = 'owner'; a live member row = its level, but only while
 *     the person shares a workspace with the agent (`botWorkspacesFor`, spec §5
 *     rule 3) — otherwise 'none'.
 *   - An agent with no meta row gets one lazily, by the same rule as the boot
 *     seed (db/agent-ownership-seed.ts). If nobody could own it yet, the install
 *     admins are treated as owner and everyone else as 'none'.
 *
 * This answers "who may use the agent". What the agent itself may reach
 * (bot-workspaces, Full access, secret grants) is unchanged and decided elsewhere.
 */
import { getDb } from '../../db/index.js'
import { readFlag } from '../../lib/settings.js'
import { agentOwnershipPlan, applyAgentOwnershipPlan } from '../../db/agent-ownership-seed.js'
import { botWorkspacesFor } from './bot-workspaces.js'

export const MULTIPLAYER_AGENTS_SETTING = 'multiplayer_agents_enabled'

export type AgentLevel = 'none' | 'viewer' | 'member' | 'manager' | 'owner'
export type MemberLevel = 'viewer' | 'member' | 'manager'
export type AgentVisibility = 'private' | 'team'
export type ApprovalPolicy = 'any_member' | 'owner' | 'named'

export const AGENT_LEVELS: readonly AgentLevel[] = ['none', 'viewer', 'member', 'manager', 'owner']
export const MEMBER_LEVELS: readonly MemberLevel[] = ['viewer', 'member', 'manager']

export function isMemberLevel(v: unknown): v is MemberLevel {
  return typeof v === 'string' && (MEMBER_LEVELS as readonly string[]).includes(v)
}

/** True when `level` is at least `min` in the order none < viewer < member < manager < owner. */
export function levelAtLeast(level: AgentLevel, min: AgentLevel): boolean {
  return AGENT_LEVELS.indexOf(level) >= AGENT_LEVELS.indexOf(min)
}

export function multiplayerAgentsEnabled(): boolean {
  return readFlag(getDb, MULTIPLAYER_AGENTS_SETTING, false)
}

export interface AgentMeta {
  slug: string
  visibility: AgentVisibility
  owner_user_id: number
  identity_user_id: number | null
  approval_policy: ApprovalPolicy
  promoted_at: string | null
  promoted_by: number | null
  created_at: string
}

export interface AgentMember {
  slug: string
  user_id: number
  level: MemberLevel
  can_approve: boolean
  granted_by: number | null
  granted_at: string
}

export class AgentAccessError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message)
  }
}

function readMeta(slug: string): AgentMeta | null {
  const row = getDb().prepare('SELECT * FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as AgentMeta | undefined
  return row ?? null
}

/** The agent's meta row, created lazily (seed rule) when missing. Null = nobody could own it yet. */
export function getAgentMeta(slug: string): AgentMeta | null {
  const existing = readMeta(slug)
  if (existing) return existing
  const db = getDb()
  const plan = agentOwnershipPlan(db, slug)
  if (!plan) return null
  db.transaction(() => { applyAgentOwnershipPlan(db, plan, 'lazy_first_read') })()
  return readMeta(slug)
}

export function listAgentMembers(slug: string): AgentMember[] {
  const rows = getDb().prepare(
    `SELECT slug, user_id, level, can_approve, granted_by, granted_at FROM agent_chat_bot_members
      WHERE slug = ? AND revoked_at IS NULL ORDER BY user_id`,
  ).all(slug) as Array<Omit<AgentMember, 'can_approve'> & { can_approve: number }>
  return rows.map(r => ({ ...r, can_approve: !!r.can_approve }))
}

function userRole(userId: number): string | null {
  const row = getDb().prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined
  return row?.role ?? null
}

/** The level a person has on an agent. See the file header for the rules. */
export function agentLevel(slug: string, userId: number): AgentLevel {
  if (!multiplayerAgentsEnabled()) return 'owner'
  const role = userRole(userId)
  if (!role) return 'none'
  const meta = getAgentMeta(slug)
  if (!meta) return role === 'admin' ? 'owner' : 'none'
  if (meta.owner_user_id === userId) return 'owner'
  if (meta.visibility !== 'team') return 'none'
  const m = getDb().prepare(
    'SELECT level FROM agent_chat_bot_members WHERE slug = ? AND user_id = ? AND revoked_at IS NULL',
  ).get(slug, userId) as { level: string } | undefined
  if (!m || !isMemberLevel(m.level)) return 'none'
  if (botWorkspacesFor({ id: userId, role }, slug).length === 0) return 'none'
  return m.level
}

/**
 * May this person transfer, promote/demote or delete the agent? Owner, or an
 * install admin (who still cannot READ a Private agent's chats: that is `agentLevel`).
 */
export function mayAdministerAgent(slug: string, userId: number): boolean {
  if (!multiplayerAgentsEnabled()) return userRole(userId) === 'admin'
  const meta = getAgentMeta(slug)
  return userRole(userId) === 'admin' || (!!meta && meta.owner_user_id === userId)
}

// ── audit ─────────────────────────────────────────────────────────────────

export type AgentAuditEvent =
  | 'message_sent' | 'thread_started' | 'tool_used' | 'approval_granted' | 'approval_denied'
  | 'member_added' | 'member_removed' | 'level_changed' | 'visibility_changed'
  | 'identity_connected' | 'identity_failed' | 'secret_grant_changed' | 'policy_changed'
  | 'owner_transferred' | 'can_approve_changed' | 'identity_changed'

export interface AgentAuditInput {
  slug: string
  event: AgentAuditEvent
  actor_user_id?: number | null
  actor_kind: 'person' | 'outside_agent' | 'agent' | 'system'
  acting_for_user_id?: number | null
  workspace?: string | null
  via?: 'web' | 'mcp' | null
  via_key_id?: number | null
  via_client_id?: string | null
  thread_id?: number | null
  message_id?: number | null
  /** Names and ids only — never a secret value. */
  detail?: Record<string, unknown> | null
}

/** Append one audit row (the table is append-only; nothing updates it). */
export function recordAgentAudit(e: AgentAuditInput): number {
  const res = getDb().prepare(
    `INSERT INTO agent_audit_log
       (agent_slug, workspace, actor_user_id, actor_kind, acting_for_user_id, via, via_key_id, via_client_id, event, thread_id, message_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    e.slug, e.workspace ?? null, e.actor_user_id ?? null, e.actor_kind, e.acting_for_user_id ?? null,
    e.via ?? null, e.via_key_id ?? null, e.via_client_id ?? null, e.event,
    e.thread_id ?? null, e.message_id ?? null, e.detail ? JSON.stringify(e.detail) : null,
  )
  return Number(res.lastInsertRowid)
}

// ── ownership writes (callers check who may do them; these keep the invariants) ──

function requireMeta(slug: string): AgentMeta {
  const meta = getAgentMeta(slug)
  if (!meta) throw new AgentAccessError('no_owner', 'This agent has no owner yet.', 409)
  return meta
}

function requireUser(userId: number): void {
  if (!userRole(userId)) throw new AgentAccessError('no_such_user', 'No such user.', 404)
}

/**
 * Private → Team or back (spec §6.3). Going back to Private removes every member
 * (revoked, history kept) — a Private agent never has member rows.
 */
export function setAgentVisibility(slug: string, visibility: AgentVisibility, actorUserId: number): AgentMeta {
  if (visibility !== 'private' && visibility !== 'team') throw new AgentAccessError('bad_visibility', 'visibility must be private or team')
  const meta = requireMeta(slug)
  if (meta.visibility === visibility) return meta
  const db = getDb()
  db.transaction(() => {
    if (visibility === 'team') {
      db.prepare(`UPDATE agent_chat_bot_meta SET visibility = 'team', promoted_at = datetime('now'), promoted_by = ? WHERE slug = ?`).run(actorUserId, slug)
    } else {
      db.prepare(`UPDATE agent_chat_bot_meta SET visibility = 'private' WHERE slug = ?`).run(slug)
      db.prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = ? AND revoked_at IS NULL`).run(slug)
    }
    recordAgentAudit({ slug, event: 'visibility_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { from: meta.visibility, to: visibility } })
  })()
  return readMeta(slug)!
}

/** Add a member or change their level. Team agents only; never the owner. */
export function upsertAgentMember(
  slug: string, userId: number, level: MemberLevel, actorUserId: number, opts: { can_approve?: boolean } = {},
): AgentMember {
  if (!isMemberLevel(level)) throw new AgentAccessError('bad_level', 'level must be viewer, member or manager')
  const meta = requireMeta(slug)
  if (meta.visibility !== 'team') throw new AgentAccessError('private_agent', 'A Private agent has no members. Make it a Team agent first.', 409)
  if (meta.owner_user_id === userId) throw new AgentAccessError('is_owner', 'The owner is not a member row.', 409)
  requireUser(userId)
  const db = getDb()
  const before = db.prepare('SELECT level, can_approve, revoked_at FROM agent_chat_bot_members WHERE slug = ? AND user_id = ?').get(slug, userId) as { level: string; can_approve: number; revoked_at: string | null } | undefined
  const live = before && before.revoked_at == null
  // A level change that does not name can_approve keeps the member's current
  // setting; only a new (or re-added) member starts at 1 (card #903031 F4).
  const canApprove = opts.can_approve === undefined ? (live ? before!.can_approve : 1) : (opts.can_approve ? 1 : 0)
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_chat_bot_members (slug, user_id, level, can_approve, granted_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(slug, user_id) DO UPDATE SET level = excluded.level, can_approve = excluded.can_approve,
         granted_by = excluded.granted_by, granted_at = datetime('now'), revoked_at = NULL`,
    ).run(slug, userId, level, canApprove, actorUserId)
    if (!live) {
      recordAgentAudit({ slug, event: 'member_added', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { user_id: userId, level, can_approve: !!canApprove } })
      return
    }
    if (before!.level !== level) {
      recordAgentAudit({ slug, event: 'level_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { user_id: userId, from: before!.level, to: level } })
    }
    if (!!before!.can_approve !== !!canApprove) {
      recordAgentAudit({ slug, event: 'can_approve_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { user_id: userId, from: !!before!.can_approve, to: !!canApprove } })
    }
  })()
  return listAgentMembers(slug).find(m => m.user_id === userId)!
}

/** Remove a member (the row is kept, marked revoked). Returns false when they were not a member. */
export function removeAgentMember(slug: string, userId: number, actorUserId: number): boolean {
  const db = getDb()
  return db.transaction(() => {
    const res = db.prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = ? AND user_id = ? AND revoked_at IS NULL`).run(slug, userId)
    if (res.changes === 0) return false
    recordAgentAudit({ slug, event: 'member_removed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { user_id: userId } })
    return true
  })()
}

/** Hand the agent to another person. A member who becomes owner stops being a member row. */
export function transferAgentOwner(slug: string, newOwnerId: number, actorUserId: number): AgentMeta {
  const meta = requireMeta(slug)
  requireUser(newOwnerId)
  if (meta.owner_user_id === newOwnerId) return meta
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE agent_chat_bot_meta SET owner_user_id = ? WHERE slug = ?').run(newOwnerId, slug)
    db.prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = ? AND user_id = ? AND revoked_at IS NULL`).run(slug, newOwnerId)
    recordAgentAudit({ slug, event: 'owner_transferred', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { from: meta.owner_user_id, to: newOwnerId } })
  })()
  return readMeta(slug)!
}

// ── read model for routes (obj 903028, phase 2) ───────────────────────────

export interface AgentAccessSummary {
  visibility: AgentVisibility
  /** The caller's own level ('none' for an install admin on someone's Private agent). */
  level: AgentLevel
  owner_user_id: number | null
  approval_policy: ApprovalPolicy
  member_count: number
}

/** What a list or header shows about an agent's sharing, for one caller. */
export function agentAccessSummary(slug: string, userId: number): AgentAccessSummary {
  const meta = getAgentMeta(slug)
  const count = meta
    ? (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_members WHERE slug = ? AND revoked_at IS NULL').get(slug) as { n: number }).n
    : 0
  return {
    visibility: meta?.visibility ?? 'private',
    level: agentLevel(slug, userId),
    owner_user_id: meta?.owner_user_id ?? null,
    approval_policy: meta?.approval_policy ?? 'any_member',
    member_count: count,
  }
}

/**
 * May `actor` (at `actorLevel`) set `target` to `next` (or remove them, next = null)?
 * Spec §5: managers manage members but not the owner or other managers, and never
 * make someone a manager; the owner (or an install admin administering the agent)
 * may do anything. Returns an error code, or null when allowed.
 */
export function memberChangeRefusal(
  actorLevel: AgentLevel, actorAdministers: boolean, targetCurrent: MemberLevel | null, next: MemberLevel | null,
): string | null {
  if (actorLevel === 'owner' || actorAdministers) return null
  if (actorLevel !== 'manager') return 'not_manager'
  if (targetCurrent === 'manager') return 'manager_peer'
  if (next === 'manager') return 'owner_only_manager'
  return null
}

/**
 * People who could be invited to this agent (phase 3, members picker): every
 * person who shares a workspace with the agent (spec §5 rule 3), minus the owner
 * and live members. Never an agent identity user. Names only.
 */
export function agentMemberCandidates(slug: string): Array<{ user_id: number; username: string }> {
  const db = getDb()
  const meta = getAgentMeta(slug)
  const taken = new Set<number>(listAgentMembers(slug).map(m => m.user_id))
  if (meta) taken.add(meta.owner_user_id)
  const users = db.prepare(`SELECT id, username, role FROM users WHERE kind != 'agent' ORDER BY username`).all() as Array<{ id: number; username: string; role: string }>
  return users
    .filter(u => !taken.has(u.id) && botWorkspacesFor({ id: u.id, role: u.role }, slug).length > 0)
    .map(u => ({ user_id: u.id, username: u.username }))
}

/**
 * What becomes visible to the team when this agent goes Team (spec §6.3, the
 * promote dialog's preview): every past chat message with the agent, in every
 * lane of every person, except threads marked hidden_from_team. Counts only.
 */
export function agentTeamPreview(slug: string): { messages: number; threads: number; people: number } {
  const db = getDb()
  const row = db.prepare(
    `SELECT COUNT(*) AS messages, COUNT(DISTINCT m.user_id) AS people
       FROM agent_chat_messages m
       LEFT JOIN agent_chat_threads t ON t.id = m.thread_id
      WHERE m.agent_slug = ? AND COALESCE(t.hidden_from_team, 0) = 0`,
  ).get(slug) as { messages: number; people: number }
  const threads = (db.prepare(
    `SELECT COUNT(*) AS n FROM agent_chat_threads WHERE agent_slug = ? AND COALESCE(hidden_from_team, 0) = 0`,
  ).get(slug) as { n: number }).n
  return { messages: row.messages, threads, people: row.people }
}

// ── approvals (obj 903028, multiplayer phase 5, spec §8) ───────────────────

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['any_member', 'owner', 'named']

export function isApprovalPolicy(v: unknown): v is ApprovalPolicy {
  return typeof v === 'string' && (APPROVAL_POLICIES as readonly string[]).includes(v)
}

/**
 * May this person approve what a TEAM agent proposes (send its draft, answer a
 * decision it raised)? The one rule, spec §8:
 *   - only a person signed in in the browser (`browser`), never an API key,
 *     bearer token, MCP client or outside agent;
 *   - only with the switch on and only on a Team agent (a Private agent's
 *     proposals stay its owner's own, decided by the paths that existed before);
 *   - policy any_member: member or above; owner: the owner or an install admin;
 *     named: the owner, or a member / manager whose row has can_approve.
 * A viewer never approves. This does NOT widen the card-level owner rule
 * (`isVerifiedOwner` in lib/message-provenance.ts), which stays as it was.
 */
export function canApprove(slug: string, userId: number, browser: boolean): boolean {
  if (!browser || !multiplayerAgentsEnabled()) return false
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return false
  const level = agentLevel(slug, userId)
  if (meta.approval_policy === 'owner') return level === 'owner' || userRole(userId) === 'admin'
  if (!levelAtLeast(level, 'member')) return false
  if (meta.approval_policy === 'named' && level !== 'owner') {
    return !!listAgentMembers(slug).find(m => m.user_id === userId)?.can_approve
  }
  return true
}

/** Change who may approve (owner or manager decides; the caller checks that). Audited. */
export function setApprovalPolicy(slug: string, policy: ApprovalPolicy, actorUserId: number): AgentMeta {
  if (!isApprovalPolicy(policy)) throw new AgentAccessError('bad_policy', 'approval_policy must be any_member, owner or named')
  const meta = requireMeta(slug)
  if (meta.approval_policy === policy) return meta
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE agent_chat_bot_meta SET approval_policy = ? WHERE slug = ?').run(policy, slug)
    recordAgentAudit({ slug, event: 'policy_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { from: meta.approval_policy, to: policy } })
  })()
  return readMeta(slug)!
}

/**
 * A teammate sent a Team agent's draft (spec §8): stamp who approved it and write
 * the `approval_granted` audit row, in one transaction. Ids only, never content.
 */
export function recordDraftApproval(slug: string, draftId: number, approverUserId: number, authorUserId: number): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare('UPDATE agent_chat_drafts SET approved_by = ? WHERE id = ?').run(approverUserId, draftId)
    recordAgentAudit({
      slug, event: 'approval_granted', actor_user_id: approverUserId, actor_kind: 'person', via: 'web',
      acting_for_user_id: null, detail: { draft_id: draftId, author_user_id: authorUserId, what: 'draft_send' },
    })
  })()
}
