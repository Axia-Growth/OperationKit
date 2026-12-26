/**
 * Who owns an agent that existed before multiplayer agents (obj 903016, spec §10).
 *
 * Today's behaviour is kept: every agent becomes Private, owned by the person
 * who used it most. An agent more than one person has chatted with is shared in
 * practice, so it becomes Team, owned by the first install admin, and every
 * other person who chatted with it becomes a `member` — nobody loses access.
 *
 * The SAME rule (`agentOwnershipPlan`) is used by the one-time boot seed and by
 * the lazy create on first read (services/agent-chat/agent-access.ts), so an
 * agent first seen after the seed gets exactly what the seed would have given it.
 * Writes nothing while there is no user to own it.
 */
import type Database from 'better-sqlite3'
import { runOnce } from './table-rebuild.js'

export const AGENT_OWNERSHIP_SEED_MARKER = 'agent_chat_bot_meta_seed_v1'

export interface AgentOwnershipPlan {
  slug: string
  visibility: 'private' | 'team'
  owner_user_id: number
  /** Team only: people who chatted with it, minus the owner. */
  members: number[]
}

function firstAdmin(db: Database.Database): number | null {
  const row = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined
  return row?.id ?? null
}

/** The plan for one agent, or null when there is nobody who could own it. */
export function agentOwnershipPlan(db: Database.Database, slug: string): AgentOwnershipPlan | null {
  // People (still on the install) who have a lane with this agent, busiest first.
  const chatters = db.prepare(
    `SELECT m.user_id AS user_id, COUNT(*) AS n
       FROM agent_chat_messages m JOIN users u ON u.id = m.user_id
      WHERE m.agent_slug = ?
      GROUP BY m.user_id
      ORDER BY n DESC, m.user_id ASC`,
  ).all(slug) as Array<{ user_id: number; n: number }>
  const admin = firstAdmin(db)
  if (chatters.length >= 2) {
    const owner = admin ?? chatters[0].user_id
    return {
      slug,
      visibility: 'team',
      owner_user_id: owner,
      members: chatters.map(c => c.user_id).filter(id => id !== owner),
    }
  }
  if (chatters.length === 1) return { slug, visibility: 'private', owner_user_id: chatters[0].user_id, members: [] }
  if (admin == null) return null
  return { slug, visibility: 'private', owner_user_id: admin, members: [] }
}

/** Write one plan (no-op when the agent already has a row). Returns true when it wrote. */
export function applyAgentOwnershipPlan(db: Database.Database, plan: AgentOwnershipPlan, actor: string): boolean {
  const res = db.prepare(
    `INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES (?, ?, ?)
     ON CONFLICT(slug) DO NOTHING`,
  ).run(plan.slug, plan.visibility, plan.owner_user_id)
  if (res.changes === 0) return false
  const addMember = db.prepare(
    `INSERT INTO agent_chat_bot_members (slug, user_id, level, granted_by) VALUES (?, ?, 'member', NULL)
     ON CONFLICT(slug, user_id) DO NOTHING`,
  )
  for (const uid of plan.members) addMember.run(plan.slug, uid)
  db.prepare(
    `INSERT INTO agent_audit_log (agent_slug, actor_kind, event, detail) VALUES (?, 'system', 'visibility_changed', ?)`,
  ).run(plan.slug, JSON.stringify({ via: actor, visibility: plan.visibility, owner_user_id: plan.owner_user_id, members: plan.members }))
  return true
}

/**
 * One-time seed over every agent that has chat history. Returns the Team agents
 * it made, so the boot log lists them for the owner to confirm (spec §10).
 */
export function seedAgentOwnershipOnce(db: Database.Database, log: (line: string) => void = () => {}): AgentOwnershipPlan[] {
  const team: AgentOwnershipPlan[] = []
  runOnce(db, AGENT_OWNERSHIP_SEED_MARKER, () => {
    const slugs = (db.prepare('SELECT DISTINCT agent_slug FROM agent_chat_messages ORDER BY agent_slug').all() as Array<{ agent_slug: string }>)
      .map(r => r.agent_slug)
    for (const slug of slugs) {
      const plan = agentOwnershipPlan(db, slug)
      if (!plan) continue
      if (applyAgentOwnershipPlan(db, plan, 'boot_seed') && plan.visibility === 'team') team.push(plan)
    }
  })
  for (const p of team) {
    log(`[multiplayer-agents] seeded "${p.slug}" as TEAM (owner user ${p.owner_user_id}, members ${p.members.join(', ') || 'none'}) — confirm`)
  }
  return team
}
