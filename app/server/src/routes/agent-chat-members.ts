/**
 * Members, visibility and owner of a chat agent (obj 903028, multiplayer phase 2, spec §5).
 *
 *   GET    /agents/:slug/members              viewer (or an install admin): sharing + member list
 *   PUT    /agents/:slug/members/:userId      { level, can_approve? }  manager / owner / admin
 *   DELETE /agents/:slug/members/:userId                               manager / owner / admin
 *   GET    /agents/:slug/members/candidates   manager / owner / admin: people who could be invited (phase 3)
 *   GET    /agents/:slug/visibility/preview   owner / admin: what turns visible to the team (phase 3)
 *   PUT    /agents/:slug/visibility           { visibility }           owner / admin
 *   PUT    /agents/:slug/owner                { user_id }              owner / admin
 *   PUT    /agents/:slug/approval-policy      { approval_policy }      manager / owner / admin (phase 5)
 *   GET    /agents/:slug/team/messages        viewer on a Team agent: the shared feed (phase 3)
 *   GET    /agents/:slug/team/threads/:id     viewer on a Team agent: one thread (phase 3)
 *   POST   /agents/:slug/team/threads/:id/read  viewer: the viewer's own read mark (phase 4)
 *
 * The two team reads answer 404 (never 403) when the switch is off, the agent is
 * Private, or the caller is below viewer, and refuse API keys like every chat read.
 *
 * Writes need a person signed in in the browser (never an API key or bearer
 * token) and the switch on (`settings.multiplayer_agents_enabled='1'`): with the
 * switch off everyone is 'owner' of everything, so a write would let anyone
 * change anyone's agent. Off = 409 `multiplayer_disabled`, nothing written.
 * Every write goes through `agent-access.ts`, which keeps the invariants and
 * writes the `agent_audit_log` row.
 */
import { Router, type Response } from 'express'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { readSettingTrimmed } from '../lib/settings.js'
import { agentForUserOr404 } from './agent-chat-access.js'
import {
  AgentAccessError,
  agentAccessSummary,
  agentLevel,
  agentMemberCandidates,
  agentTeamPreview,
  canApprove,
  isApprovalPolicy,
  isMemberLevel,
  levelAtLeast,
  listAgentMembers,
  mayAdministerAgent,
  memberChangeRefusal,
  multiplayerAgentsEnabled,
  removeAgentMember,
  setApprovalPolicy,
  setAgentVisibility,
  transferAgentOwner,
  upsertAgentMember,
} from '../services/agent-chat/agent-access.js'
import { botWorkspacesFor } from '../services/agent-chat/bot-workspaces.js'
import { markTeamThreadRead, mayReadTeamFeed, teamFeed, teamThread, teamThreadMessages } from '../services/agent-chat/team-feed.js'

const router: Router = Router()

/** Who may make an agent a Team agent: 'all' (default, spec §5 rule 5) or 'admins'. */
export const TEAM_AGENT_CREATE_ROLES_SETTING = 'team_agent_create_roles'

const REFUSALS: Record<string, string> = {
  not_manager: 'Only a manager or the owner can change members.',
  manager_peer: 'A manager cannot change another manager. Ask the owner.',
  owner_only_manager: 'Only the owner can make someone a manager.',
}

function userName(id: number | null): string | null {
  if (id == null) return null
  const r = getDb().prepare('SELECT username FROM users WHERE id = ?').get(id) as { username?: string } | undefined
  return r?.username ?? null
}

function guardWrite(req: AuthRequest, res: Response): boolean {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only a person signed in in the browser can change who uses an agent.', code: 'browser_only' })
    return false
  }
  if (!multiplayerAgentsEnabled()) {
    res.status(409).json({ error: 'Team agents are not switched on for this install yet.', code: 'multiplayer_disabled' })
    return false
  }
  return true
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof AgentAccessError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  console.error('[agent-chat-members] failed:', err instanceof Error ? err.message : err)
  res.status(500).json({ error: 'That did not work. Try again.' })
}

function payload(slug: string, userId: number, browser = false) {
  const access = agentAccessSummary(slug, userId)
  return {
    enabled: multiplayerAgentsEnabled(),
    ...access,
    owner_name: userName(access.owner_user_id),
    can_administer: mayAdministerAgent(slug, userId),
    /** Phase 5: may THIS person approve the agent's proposals (browser only, switch on, Team agent). */
    can_approve: canApprove(slug, userId, browser),
    members: listAgentMembers(slug).map(m => ({
      user_id: m.user_id, username: userName(m.user_id), level: m.level, can_approve: m.can_approve, granted_at: m.granted_at,
    })),
  }
}

router.get('/agents/:slug/members', (req: AuthRequest, res) => {
  // Switch off: the route does not exist yet (same 404 as an unknown agent) and
  // reads nothing, so it lazily seeds no meta row (card #903031 F3).
  if (!multiplayerAgentsEnabled()) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return
  }
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  res.json(payload(a.slug, req.user!.id, isBrowserPerson(req)))
})

router.get('/agents/:slug/members/candidates', (req: AuthRequest, res) => {
  // Switch off: same missing-agent 404 as GET /members above, before any lookup (card #903039).
  if (!multiplayerAgentsEnabled()) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return
  }
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  res.json({ candidates: agentMemberCandidates(a.slug) })
})

router.get('/agents/:slug/visibility/preview', (req: AuthRequest, res) => {
  // Switch off: same missing-agent 404 as GET /members above, before any lookup (card #903039).
  if (!multiplayerAgentsEnabled()) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return
  }
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  if (!mayAdministerAgent(a.slug, req.user!.id)) { res.status(403).json({ error: 'Only the owner can change this.', code: 'owner_only' }); return }
  res.json(agentTeamPreview(a.slug))
})

function teamAgentOr404(req: AuthRequest, res: Response) {
  // Switch off: the team reads do not exist yet, for an API key too (card #903039).
  if (!multiplayerAgentsEnabled()) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return null
  }
  if (req.authVia === 'agent_api_key') {
    res.status(403).json({ error: 'Chat history is private to the person' })
    return null
  }
  const a = agentForUserOr404(req, res, 'viewer')
  if (!a) return null
  if (!mayReadTeamFeed(a.slug, req.user!.id)) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return null
  }
  return a
}

router.get('/agents/:slug/team/messages', (req: AuthRequest, res) => {
  const a = teamAgentOr404(req, res)
  if (!a) return
  res.json({ messages: teamFeed(a.slug, a.name, { afterId: Number(req.query.after) || 0, limit: Number(req.query.limit) || undefined, viewerId: req.user!.id }) })
})

router.get('/agents/:slug/team/threads/:id', (req: AuthRequest, res) => {
  const a = teamAgentOr404(req, res)
  if (!a) return
  const id = Number(req.params.id)
  const thread = teamThread(a.slug, id)
  const messages = thread ? teamThreadMessages(a.slug, a.name, id, { afterId: Number(req.query.after) || 0 }) : null
  if (!thread || !messages) { res.status(404).json({ error: 'Thread not found' }); return }
  res.json({ thread, messages })
})

router.post('/agents/:slug/team/threads/:id/read', (req: AuthRequest, res) => {
  const a = teamAgentOr404(req, res)
  if (!a) return
  if (!markTeamThreadRead(a.slug, Number(req.params.id), req.user!.id)) { res.status(404).json({ error: 'Thread not found' }); return }
  res.json({ ok: true })
})

router.put('/agents/:slug/members/:userId', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  const target = Number(req.params.userId)
  const level = req.body?.level
  if (!Number.isInteger(target) || target <= 0) { res.status(400).json({ error: 'Bad user id', code: 'bad_user' }); return }
  if (!isMemberLevel(level)) { res.status(400).json({ error: 'level must be viewer, member or manager', code: 'bad_level' }); return }
  const uid = req.user!.id
  const current = listAgentMembers(a.slug).find(m => m.user_id === target)?.level ?? null
  const refusal = memberChangeRefusal(agentLevel(a.slug, uid), mayAdministerAgent(a.slug, uid), current, level)
  if (refusal) { res.status(403).json({ error: REFUSALS[refusal], code: refusal }); return }
  // Spec §5 rule 3: a member must share a workspace with the agent, or the invite
  // would hand them knowledge from a workspace they are not in.
  const role = (getDb().prepare('SELECT role FROM users WHERE id = ?').get(target) as { role?: string } | undefined)?.role
  if (!role) { res.status(404).json({ error: 'No such user.', code: 'no_such_user' }); return }
  if (botWorkspacesFor({ id: target, role }, a.slug).length === 0) {
    res.status(409).json({ error: 'That person is in none of the workspaces this agent works in.', code: 'no_shared_workspace' })
    return
  }
  try {
    const canApprove = typeof req.body?.can_approve === 'boolean' ? req.body.can_approve : undefined
    upsertAgentMember(a.slug, target, level, uid, canApprove === undefined ? {} : { can_approve: canApprove })
    res.json(payload(a.slug, uid, isBrowserPerson(req)))
  } catch (err) { sendError(res, err) }
})

router.delete('/agents/:slug/members/:userId', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'manager')
  if (!a) return
  const target = Number(req.params.userId)
  if (!Number.isInteger(target) || target <= 0) { res.status(400).json({ error: 'Bad user id', code: 'bad_user' }); return }
  const uid = req.user!.id
  const current = listAgentMembers(a.slug).find(m => m.user_id === target)?.level ?? null
  if (!current) { res.status(404).json({ error: 'That person is not a member.', code: 'not_member' }); return }
  const refusal = memberChangeRefusal(agentLevel(a.slug, uid), mayAdministerAgent(a.slug, uid), current, null)
  if (refusal) { res.status(403).json({ error: REFUSALS[refusal], code: refusal }); return }
  try {
    removeAgentMember(a.slug, target, uid)
    res.json(payload(a.slug, uid, isBrowserPerson(req)))
  } catch (err) { sendError(res, err) }
})

router.put('/agents/:slug/visibility', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  const uid = req.user!.id
  if (!mayAdministerAgent(a.slug, uid)) { res.status(403).json({ error: 'Only the owner can change this.', code: 'owner_only' }); return }
  const visibility = req.body?.visibility
  if (visibility !== 'private' && visibility !== 'team') { res.status(400).json({ error: 'visibility must be private or team', code: 'bad_visibility' }); return }
  if (visibility === 'team' && readSettingTrimmed(getDb, TEAM_AGENT_CREATE_ROLES_SETTING) === 'admins' && req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin can make a Team agent on this install.', code: 'team_admins_only' })
    return
  }
  try {
    setAgentVisibility(a.slug, visibility, uid)
    res.json(payload(a.slug, uid, isBrowserPerson(req)))
  } catch (err) { sendError(res, err) }
})

/**
 * Who may approve what the agent proposes (spec §8): any_member (default), owner
 * or named (members whose row has can_approve). A manager, the owner or an admin
 * administering the agent changes it; one audited `policy_changed` row.
 */
router.put('/agents/:slug/approval-policy', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  const uid = req.user!.id
  if (!levelAtLeast(agentLevel(a.slug, uid), 'manager') && !mayAdministerAgent(a.slug, uid)) {
    res.status(403).json({ error: 'Only a manager or the owner can change who approves.', code: 'not_manager' })
    return
  }
  const policy = req.body?.approval_policy
  if (!isApprovalPolicy(policy)) { res.status(400).json({ error: 'approval_policy must be any_member, owner or named', code: 'bad_policy' }); return }
  try {
    setApprovalPolicy(a.slug, policy, uid)
    res.json(payload(a.slug, uid, true))
  } catch (err) { sendError(res, err) }
})

router.put('/agents/:slug/owner', (req: AuthRequest, res) => {
  if (!guardWrite(req, res)) return
  const a = agentForUserOr404(req, res, 'viewer', { metadataOnly: true })
  if (!a) return
  const uid = req.user!.id
  if (!mayAdministerAgent(a.slug, uid)) { res.status(403).json({ error: 'Only the owner can change this.', code: 'owner_only' }); return }
  const target = Number(req.body?.user_id)
  if (!Number.isInteger(target) || target <= 0) { res.status(400).json({ error: 'user_id is required', code: 'bad_user' }); return }
  try {
    transferAgentOwner(a.slug, target, uid)
    res.json(payload(a.slug, uid, isBrowserPerson(req)))
  } catch (err) { sendError(res, err) }
})

export default router
