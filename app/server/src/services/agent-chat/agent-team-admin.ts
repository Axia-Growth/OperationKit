/**
 * Multiplayer agents phase 9 (obj 903028, spec §6.6, §5.6, §9.3): the agent's
 * Activity view over `agent_audit_log`, and the agent's OWN secrets, by name only.
 *
 *   - `listAgentAudit` reads the append-only log for ONE agent, newest first, with
 *     filters (person, event, date range) and a keyset cursor. Rows carry who did
 *     it (username, never an email) and the stored detail, which never holds a
 *     secret value or chat text (every writer stores names / ids / states only).
 *   - `agentSecretNames` lists what the agent may use: the secrets it owns (on its
 *     identity user, scope `user`) and the per-workspace bot grants
 *     (`agent_chat_bot_secret_grants`). Names, scopes and dates only, never a value.
 *   - `setAgentOwnSecret` / `deleteAgentOwnSecret` write the agent's own secrets on
 *     its identity user through the secrets store (write-only, audited there), plus
 *     one `secret_grant_changed` row here.
 *   - `chatBrokerUserFor` is who a chat turn's secrets broker call acts as: for a
 *     Team agent (switch on) the agent's identity user, never the person asking
 *     (spec §5.6); otherwise the person, exactly as before.
 *
 * Every function refuses while the switch is off; the routes check the level.
 */
import type { AgentAuditEntry, AgentSecretName } from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import { deleteSecret, listSecrets, setSecret } from '../secrets-store.js'
import { AgentAccessError, getAgentMeta, multiplayerAgentsEnabled, recordAgentAudit, type AgentAuditEvent } from './agent-access.js'
import { ensureIdentityUser, identityRow } from './agent-identity.js'

const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/
/** Rows a page may carry. */
export const AUDIT_PAGE_MAX = 200
const AUDIT_PAGE_DEFAULT = 50
const MAX_SECRET_CHARS = 16_384

function refuse(code: string, text: string, status = 400): never {
  throw new AgentAccessError(code, text, status)
}

function requireOn(): void {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled', 'Team agents are not switched on for this install yet.', 409)
}

function requireTeam(slug: string): void {
  requireOn()
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') refuse('not_team', 'Only a Team agent owns secrets of its own. A Private agent uses its owner\'s.')
}

export interface AuditFilters {
  actor_user_id?: number
  event?: string
  since?: string
  until?: string
  before_id?: number
  limit?: number
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?Z?$/

/** Parse query strings into filters; a malformed value is a 400 (never silently dropped). */
export function parseAuditFilters(q: Record<string, unknown>): AuditFilters {
  const one = (k: string): string | undefined => {
    // A repeated filter (?event=a&event=b) arrives as an array: refuse it, never drop it (obj 903501, review F3).
    if (q[k] !== undefined && typeof q[k] !== 'string') refuse('bad_filter', `${k} must be given once`)
    return typeof q[k] === 'string' && q[k] !== '' ? String(q[k]) : undefined
  }
  const int = (k: string): number | undefined => {
    const v = one(k)
    if (v === undefined) return undefined
    if (!/^\d{1,12}$/.test(v)) refuse('bad_filter', `${k} must be a whole number`)
    return Number(v)
  }
  const date = (k: string): string | undefined => {
    const v = one(k)
    if (v === undefined) return undefined
    if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v))) refuse('bad_filter', `${k} must be a date (YYYY-MM-DD)`)
    return v.replace('T', ' ').replace('Z', '')
  }
  const event = one('event')
  if (event !== undefined && !/^[a-z_]{1,40}$/.test(event)) refuse('bad_filter', 'event is not a known event name')
  const limit = int('limit')
  return {
    actor_user_id: int('actor'),
    event,
    since: date('since'),
    until: date('until'),
    before_id: int('before_id'),
    limit: limit === undefined ? AUDIT_PAGE_DEFAULT : Math.max(1, Math.min(AUDIT_PAGE_MAX, limit)),
  }
}

interface AuditRow {
  id: number; ts: string; workspace: string | null; actor_user_id: number | null; actor_kind: string
  acting_for_user_id: number | null; via: string | null; via_key_id: number | null; via_client_id: string | null
  event: string; thread_id: number | null; message_id: number | null; detail: string | null
  actor_name: string | null; acting_for_name: string | null
}

/** One page of the agent's audit log, newest first, plus the cursor for the next page. */
export function listAgentAudit(slug: string, f: AuditFilters): { entries: AgentAuditEntry[]; next_before_id: number | null; events: string[] } {
  requireOn()
  const where: string[] = ['l.agent_slug = ?']
  const args: unknown[] = [slug]
  if (f.actor_user_id !== undefined) { where.push('(l.actor_user_id = ? OR l.acting_for_user_id = ?)'); args.push(f.actor_user_id, f.actor_user_id) }
  if (f.event !== undefined) { where.push('l.event = ?'); args.push(f.event) }
  if (f.since !== undefined) { where.push('l.ts >= ?'); args.push(f.since) }
  if (f.until !== undefined) {
    // A bare date means the whole of that day.
    where.push(f.until.length === 10 ? "l.ts < date(?, '+1 day')" : 'l.ts <= ?')
    args.push(f.until)
  }
  if (f.before_id !== undefined) { where.push('l.id < ?'); args.push(f.before_id) }
  const limit = f.limit ?? AUDIT_PAGE_DEFAULT
  const db = getDb()
  const rows = db.prepare(
    `SELECT l.*, a.username AS actor_name, p.username AS acting_for_name
       FROM agent_audit_log l
       LEFT JOIN users a ON a.id = l.actor_user_id
       LEFT JOIN users p ON p.id = l.acting_for_user_id
      WHERE ${where.join(' AND ')}
      ORDER BY l.id DESC
      LIMIT ?`,
  ).all(...args, limit + 1) as AuditRow[]
  const more = rows.length > limit
  const page = rows.slice(0, limit)
  const entries: AgentAuditEntry[] = page.map(r => {
    let detail: Record<string, unknown> | null = null
    try { detail = r.detail ? JSON.parse(r.detail) as Record<string, unknown> : null } catch { detail = null }
    return {
      id: r.id, ts: r.ts, workspace: r.workspace, event: r.event,
      actor: { user_id: r.actor_user_id, name: r.actor_name, kind: r.actor_kind },
      acting_for: r.acting_for_user_id === null ? null : { user_id: r.acting_for_user_id, name: r.acting_for_name },
      via: r.via, via_key_id: r.via_key_id, via_client_id: r.via_client_id,
      thread_id: r.thread_id, message_id: r.message_id, detail,
    }
  })
  const events = (db.prepare('SELECT DISTINCT event FROM agent_audit_log WHERE agent_slug = ? ORDER BY event').all(slug) as Array<{ event: string }>).map(r => r.event)
  return { entries, next_before_id: more ? page[page.length - 1].id : null, events }
}

/** What the agent may use, by name: its own secrets and its per-workspace grants. Never a value. */
export function agentSecretNames(slug: string): AgentSecretName[] {
  requireOn()
  const out: AgentSecretName[] = []
  const uid = identityRow(slug).identity_user_id
  if (typeof uid === 'number') {
    for (const s of listSecrets({ scopeType: 'user', userId: uid })) {
      out.push({ name: s.key, source: 'own', workspace: null, updated_at: s.updatedAt ?? null })
    }
  }
  const grants = getDb().prepare(
    'SELECT secret_name AS name, workspace, updated_at FROM agent_chat_bot_secret_grants WHERE slug = ? ORDER BY workspace, secret_name',
  ).all(slug) as Array<{ name: string; workspace: string; updated_at: string | null }>
  for (const g of grants) out.push({ name: g.name, source: 'grant', workspace: g.workspace, updated_at: g.updated_at ?? null })
  return out
}

function auditSecret(slug: string, actorUserId: number, change: 'set' | 'replaced' | 'removed', name: string): void {
  const event: AgentAuditEvent = 'secret_grant_changed'
  recordAgentAudit({ slug, event, actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { secret: name, change } })
}

/** Store (or replace) one of the agent's own secrets. Returns the names list. */
export function setAgentOwnSecret(slug: string, rawName: unknown, rawValue: unknown, actorUserId: number): AgentSecretName[] {
  requireTeam(slug)
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!NAME_RE.test(name)) refuse('bad_name', 'A secret name is capital letters, digits and _ (for example ACME_API_KEY).')
  const value = typeof rawValue === 'string' ? rawValue : ''
  if (!value.trim()) refuse('value_required', 'Enter the value.')
  if (value.length > MAX_SECRET_CHARS) refuse('value_too_long', 'That value is too long.')
  const uid = ensureIdentityUser(slug)
  const existed = listSecrets({ scopeType: 'user', userId: uid }).some(s => s.key === name)
  setSecret({ scope: { scopeType: 'user', userId: uid }, key: name, value, actorUserId, via: `agent:${slug}`, source: 'api' })
  auditSecret(slug, actorUserId, existed ? 'replaced' : 'set', name)
  return agentSecretNames(slug)
}

/**
 * Forget one of the agent's own secrets (grants are edited in Secret access, not here).
 * Works for an agent made Private again too: a stored secret must always be removable
 * (obj 903501, review F1). Only storing one needs a Team agent.
 */
export function deleteAgentOwnSecret(slug: string, rawName: unknown, actorUserId: number): AgentSecretName[] {
  requireOn()
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  const uid = identityRow(slug).identity_user_id
  if (!NAME_RE.test(name) || typeof uid !== 'number' || !deleteSecret({ scopeType: 'user', userId: uid }, name, actorUserId, 'api')) {
    refuse('not_found', 'The agent has no secret by that name.', 404)
  }
  auditSecret(slug, actorUserId, 'removed', name)
  return agentSecretNames(slug)
}

/**
 * Who a chat turn's secrets broker call acts as (spec §5.6). A Team agent (switch
 * on) uses its own identity user, so a member's request never reaches that
 * member's own user secrets and the agent's own secrets are reachable; anything
 * else keeps the person asking, exactly as before.
 */
export function chatBrokerUserFor(slug: string, requesterUserId: number): number {
  if (!multiplayerAgentsEnabled()) return requesterUserId
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return requesterUserId
  return ensureIdentityUser(slug)
}
