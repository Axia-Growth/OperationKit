/**
 * Route-side guard for multiplayer agents (obj 903028, spec §5 rule 1, phase 2).
 *
 * Every `/api/agent-chat/agents/:slug/*` route resolves its agent through
 * `agentForUserOr404(req, res, min)`: the agent must exist AND the caller's
 * `agentLevel` must be at least `min`. No access answers the SAME 404 as a
 * missing agent, so a Private agent's existence never leaks.
 *
 * `min: 'manager'` (settings routes) also lets an install admin through
 * (`mayAdministerAgent`): admins administer every agent, they just cannot READ
 * a Private agent's chats (that needs 'viewer', which an admin does not get).
 *
 * Switch off (`settings.multiplayer_agents_enabled` not '1'): `agentLevel` is
 * 'owner' for everyone, so this is exactly the old `agentOr404`.
 */
import type { Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import type { ChatAgent } from '../services/agent-chat/agent-defs.js'
import { findAgent } from '../services/agent-chat/engine.js'
import { agentLevel, levelAtLeast, mayAdministerAgent, multiplayerAgentsEnabled, type AgentLevel } from '../services/agent-chat/agent-access.js'

/** The caller's level on an agent (admins count as 'manager' on agents they cannot read, for settings). */
export function callerAgentLevel(req: AuthRequest, slug: string): AgentLevel {
  const uid = req.user?.id
  if (typeof uid !== 'number') return 'none'
  return agentLevel(slug, uid)
}

/** True when the caller may reach `slug` at `min`. */
export function callerMayUseAgent(req: AuthRequest, slug: string, min: AgentLevel, opts: AgentGuardOptions = {}): boolean {
  const uid = req.user?.id
  if (typeof uid !== 'number') return false
  if (levelAtLeast(agentLevel(slug, uid), min)) return true
  const adminPath = min === 'manager' || opts.metadataOnly === true
  return adminPath && multiplayerAgentsEnabled() && mayAdministerAgent(slug, uid)
}

export interface AgentGuardOptions {
  /** The route returns the agent's settings/metadata, never chat content: an install admin may read it. */
  metadataOnly?: boolean
}

export function agentForUserOr404(req: AuthRequest, res: Response, min: AgentLevel = 'viewer', opts: AgentGuardOptions = {}): ChatAgent | null {
  const slug = String(req.params.slug)
  const a = findAgent(slug)
  if (!a || !callerMayUseAgent(req, a.slug, min, opts)) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return null
  }
  return a
}

/** Agents a list should show this caller: any level, or (admins) every agent so they can administer it. */
export function agentListedForCaller(req: AuthRequest, slug: string): boolean {
  if (!multiplayerAgentsEnabled()) return true
  return callerMayUseAgent(req, slug, 'viewer') || (req.user?.role === 'admin')
}
