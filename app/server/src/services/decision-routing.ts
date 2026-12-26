/**
 * Decision inbox Phase 1/3 (obj 904837): "who owns this call?"
 *
 * Each workspace may keep an ownership map (`decision_owner_routes`): a decision
 * KIND (money, legal, direction, sign_in, destructive, deploy — `askableKind`,
 * shared/decision-rules.ts) or CATEGORY (`decisionCategory`, decision-digest.ts)
 * → one person, with an optional escalation after N hours unanswered.
 *
 * The ONE resolver is `resolveDecisionOwner`:
 *   (a) hard floor — kind money / legal / deploy / destructive, or category
 *       deploy / outbound_message — goes to the WORKSPACE ADMIN (a
 *       `user_workspaces` admin of that workspace, else the first install
 *       admin), unless a route names that exact floor kind / category, which is
 *       an explicit delegation to a named person;
 *   (b) else a matching route: a kind route beats a category route;
 *   (c) else fallback: `owner_user_id` stays NULL and the decision behaves
 *       exactly as before this card (card owner or admin answers).
 * An owner must be a `users.kind = 'person'` row that is a member of the
 * workspace or an install admin. An agent-kind user is never an owner. A route
 * whose person no longer qualifies is skipped, never guessed around.
 *
 * Switch: `settings.decision_routing_enabled` (no row = OFF). Off, or a
 * workspace with no routes, = today's behaviour exactly: nothing is assigned,
 * queues and the decide check ignore the owner columns.
 *
 * Nothing here answers, sends, deploys or closes anything. Escalation only
 * moves WHO is asked, once per decision, and says so in its thread.
 * It never reads `settings.multiplayer_agents_enabled`: routing is the same
 * whichever way that switch is set.
 */
import type Database from 'better-sqlite3'
import { askableKind, type RealDecisionKind } from '@operationkit/shared'
import { readFlag } from '../lib/settings.js'
import { decisionCategory, DECISION_CATEGORIES, type DecisionCategory } from './decision-digest.js'
import { noteDecisionsChanged } from './decision-live.js'

export const DECISION_ROUTING_SETTING = 'decision_routing_enabled'

/** Kinds that never go to anyone but the workspace admin unless a route names them. */
export const FLOOR_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'deploy', 'destructive']
/** Categories that never go to anyone but the workspace admin unless a route names them. */
export const FLOOR_CATEGORIES: readonly DecisionCategory[] = ['deploy', 'outbound_message']

export const ROUTE_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'direction', 'sign_in', 'destructive', 'deploy']
export const ROUTE_CATEGORIES: readonly DecisionCategory[] = DECISION_CATEGORIES

export type OwnerSource = 'route' | 'floor' | 'fallback' | 'escalated' | 'manual'
export type RouteMatchType = 'kind' | 'category'

export interface OwnerRoute {
  id: number
  workspace: string
  match_type: RouteMatchType
  match_value: string
  owner_user_id: number
  escalate_after_hours: number | null
  escalate_to_user_id: number | null
  created_by: number | null
  created_at: string
  updated_at: string
}

export interface DecisionClass {
  kind: RealDecisionKind | null
  category: DecisionCategory
}

export interface OwnerResolution {
  owner_user_id: number | null
  source: 'route' | 'floor' | 'fallback'
  route_id: number | null
  /** Plain words: why this owner. */
  reason: string
}

export function decisionRoutingEnabled(db: Database.Database): boolean {
  return readFlag(db, DECISION_ROUTING_SETTING, false)
}

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

/** Kind + category of a briefing, by the same rules the gate and the digest use. */
export function classifyDecision(b: { context?: string | null; question?: string | null; options?: unknown; recommended_why?: string | null }): DecisionClass {
  const options = Array.isArray(b.options) ? b.options as Array<{ label?: string }> : []
  let kind: RealDecisionKind | null = null
  try {
    kind = askableKind({ context: b.context ?? '', question: b.question ?? '', options: options as never, recommended_why: b.recommended_why ?? '' })
  } catch {
    kind = null
  }
  const q = decisionCategory(b.question ?? '')
  const category = q !== 'other' ? q : decisionCategory(options.map(o => (o && typeof o.label === 'string' ? o.label : '')).join(' '))
  return { kind, category }
}

// ── people ───────────────────────────────────────────────────────────────────

interface UserRow { id: number; username: string; role: string; kind?: string | null }

function loadUser(db: Database.Database, id: number | null | undefined): UserRow | undefined {
  if (id == null || !Number.isInteger(Number(id))) return undefined
  const kindCol = hasColumn(db, 'users', 'kind') ? ', kind' : ''
  return db.prepare(`SELECT id, username, role${kindCol} FROM users WHERE id = ?`).get(Number(id)) as UserRow | undefined
}

function isMember(db: Database.Database, userId: number, workspace: string): boolean {
  if (!hasTable(db, 'user_workspaces')) return false
  return !!db.prepare('SELECT 1 FROM user_workspaces WHERE user_id = ? AND workspace = ?').get(userId, workspace)
}

/**
 * May this user own a decision in this workspace? A person (never an agent
 * identity) who is an install admin or a member of the workspace.
 */
export function validOwner(db: Database.Database, userId: number | null | undefined, workspace: string): boolean {
  const u = loadUser(db, userId)
  if (!u) return false
  if ((u.kind ?? 'person') !== 'person') return false
  return u.role === 'admin' || isMember(db, u.id, workspace)
}

/** The workspace admin: a `user_workspaces` admin of it, else the first install admin. Persons only. */
export function workspaceAdmin(db: Database.Database, workspace: string): number | null {
  const personOnly = hasColumn(db, 'users', 'kind') ? " AND COALESCE(u.kind, 'person') = 'person'" : ''
  if (hasTable(db, 'user_workspaces')) {
    const r = db.prepare(
      `SELECT u.id FROM user_workspaces uw JOIN users u ON u.id = uw.user_id
        WHERE uw.workspace = ? AND uw.role = 'admin'${personOnly} ORDER BY u.id LIMIT 1`,
    ).get(workspace) as { id: number } | undefined
    if (r) return r.id
  }
  const a = db.prepare(`SELECT u.id FROM users u WHERE u.role = 'admin'${personOnly} ORDER BY u.id LIMIT 1`).get() as { id: number } | undefined
  return a?.id ?? null
}

/** Is this user an admin of the workspace (or an install admin)? */
export function isWorkspaceAdmin(db: Database.Database, user: { id: number; role: string }, workspace: string): boolean {
  if (user.role === 'admin') return true
  if (!hasTable(db, 'user_workspaces')) return false
  return !!db.prepare("SELECT 1 FROM user_workspaces WHERE user_id = ? AND workspace = ? AND role = 'admin'").get(user.id, workspace)
}

export function usernameOf(db: Database.Database, id: number | null | undefined): string | null {
  return loadUser(db, id)?.username ?? null
}

/** People who may own a decision in this workspace (members + install admins, persons only). */
export function ownerCandidates(db: Database.Database, workspace: string): Array<{ id: number; username: string; role: string; workspace_role: string | null }> {
  const personOnly = hasColumn(db, 'users', 'kind') ? " AND COALESCE(u.kind, 'person') = 'person'" : ''
  const uw = hasTable(db, 'user_workspaces')
  const rows = db.prepare(
    `SELECT u.id, u.username, u.role, ${uw ? '(SELECT role FROM user_workspaces WHERE user_id = u.id AND workspace = ?)' : 'NULL'} AS workspace_role
       FROM users u WHERE 1 = 1${personOnly} ORDER BY u.id`,
  ).all(...(uw ? [workspace] : [])) as Array<{ id: number; username: string; role: string; workspace_role: string | null }>
  return rows.filter(r => r.role === 'admin' || r.workspace_role != null)
}

// ── routes ───────────────────────────────────────────────────────────────────

export function listOwnerRoutes(db: Database.Database, workspace: string): OwnerRoute[] {
  if (!hasTable(db, 'decision_owner_routes')) return []
  return db.prepare('SELECT * FROM decision_owner_routes WHERE workspace = ? ORDER BY match_type DESC, match_value').all(workspace) as OwnerRoute[]
}

export function getOwnerRoute(db: Database.Database, id: number): OwnerRoute | undefined {
  if (!hasTable(db, 'decision_owner_routes')) return undefined
  return db.prepare('SELECT * FROM decision_owner_routes WHERE id = ?').get(id) as OwnerRoute | undefined
}

export interface OwnerRouteInput {
  match_type: unknown
  match_value: unknown
  owner_user_id: unknown
  escalate_after_hours?: unknown
  escalate_to_user_id?: unknown
}

export type RouteInputResult =
  | { ok: true; value: { match_type: RouteMatchType; match_value: string; owner_user_id: number; escalate_after_hours: number | null; escalate_to_user_id: number | null } }
  | { ok: false; error: string; code: string }

/** Check a route a person typed. Every person is checked against the workspace. */
export function validateOwnerRoute(db: Database.Database, workspace: string, b: OwnerRouteInput): RouteInputResult {
  const type = b.match_type
  if (type !== 'kind' && type !== 'category') return { ok: false, code: 'bad_match_type', error: 'match_type must be kind or category' }
  const value = typeof b.match_value === 'string' ? b.match_value.trim() : ''
  const allowed: readonly string[] = type === 'kind' ? ROUTE_KINDS : ROUTE_CATEGORIES
  if (!allowed.includes(value)) return { ok: false, code: 'bad_match_value', error: `match_value must be one of: ${allowed.join(', ')}` }
  const owner = Number(b.owner_user_id)
  if (!Number.isInteger(owner) || !validOwner(db, owner, workspace)) {
    return { ok: false, code: 'bad_owner', error: 'The owner must be a person who is a member of this workspace or an install admin (never an agent).' }
  }
  let hours: number | null = null
  if (b.escalate_after_hours !== undefined && b.escalate_after_hours !== null && b.escalate_after_hours !== '') {
    const h = Number(b.escalate_after_hours)
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 90) return { ok: false, code: 'bad_escalate_after_hours', error: 'escalate_after_hours must be a number of hours above 0 and at most 2160, or empty for never.' }
    hours = h
  }
  let to: number | null = null
  if (b.escalate_to_user_id !== undefined && b.escalate_to_user_id !== null && b.escalate_to_user_id !== '') {
    const t = Number(b.escalate_to_user_id)
    if (!Number.isInteger(t) || !validOwner(db, t, workspace)) {
      return { ok: false, code: 'bad_escalate_to', error: 'The escalation person must be a person who is a member of this workspace or an install admin.' }
    }
    to = t
  }
  return { ok: true, value: { match_type: type, match_value: value, owner_user_id: owner, escalate_after_hours: hours, escalate_to_user_id: to } }
}

/** Insert or replace the route for (workspace, match_type, match_value). */
export function saveOwnerRoute(db: Database.Database, workspace: string, v: Extract<RouteInputResult, { ok: true }>['value'], by: number): OwnerRoute {
  db.prepare(
    `INSERT INTO decision_owner_routes (workspace, match_type, match_value, owner_user_id, escalate_after_hours, escalate_to_user_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace, match_type, match_value) DO UPDATE SET
       owner_user_id = excluded.owner_user_id,
       escalate_after_hours = excluded.escalate_after_hours,
       escalate_to_user_id = excluded.escalate_to_user_id,
       updated_at = datetime('now')`,
  ).run(workspace, v.match_type, v.match_value, v.owner_user_id, v.escalate_after_hours, v.escalate_to_user_id, by)
  const r = db.prepare('SELECT * FROM decision_owner_routes WHERE workspace = ? AND match_type = ? AND match_value = ?')
    .get(workspace, v.match_type, v.match_value) as OwnerRoute
  releaseRouteDecisions(db, r.id)
  return r
}

export function deleteOwnerRoute(db: Database.Database, workspace: string, id: number): boolean {
  const r = db.prepare('DELETE FROM decision_owner_routes WHERE id = ? AND workspace = ?').run(id, workspace)
  if (r.changes) releaseRouteDecisions(db, id)
  return r.changes > 0
}

/**
 * A route changed or went away: its open, not-yet-escalated decisions are
 * re-resolved on the next read (`assignMissingOwners`). Escalated and manual
 * owners stay where a person or the escalation put them.
 */
function releaseRouteDecisions(db: Database.Database, routeId: number): void {
  db.prepare(
    `UPDATE decisions SET owner_user_id = NULL, owner_source = NULL, owner_assigned_at = NULL, owner_route_id = NULL
      WHERE owner_route_id = ? AND state = 'open' AND owner_source = 'route'`,
  ).run(routeId)
}

// ── the resolver ─────────────────────────────────────────────────────────────

/**
 * Who owns a decision in this workspace. Pure read. Fallback (owner NULL) when
 * the workspace has no routes, so a workspace that never set a route keeps
 * today's behaviour even with routing switched on.
 */
export function resolveDecisionOwner(db: Database.Database, workspace: string, cls: DecisionClass): OwnerResolution {
  const fallback = (reason: string): OwnerResolution => ({ owner_user_id: null, source: 'fallback', route_id: null, reason })
  const routes = listOwnerRoutes(db, workspace)
  if (!routes.length) return fallback('no routes in this workspace')
  const kindRoute = cls.kind ? routes.find(r => r.match_type === 'kind' && r.match_value === cls.kind) : undefined
  const catRoute = routes.find(r => r.match_type === 'category' && r.match_value === cls.category)
  const floorKind = cls.kind && FLOOR_KINDS.includes(cls.kind) ? cls.kind : null
  const floorCat = FLOOR_CATEGORIES.includes(cls.category) ? cls.category : null
  if (floorKind || floorCat) {
    // Only a route that names the floor kind / category itself delegates it.
    const delegations = [floorKind ? kindRoute : undefined, floorCat ? catRoute : undefined]
    for (const r of delegations) {
      if (r && validOwner(db, r.owner_user_id, workspace)) {
        return { owner_user_id: r.owner_user_id, source: 'route', route_id: r.id, reason: `delegated ${r.match_type} ${r.match_value}` }
      }
    }
    const admin = workspaceAdmin(db, workspace)
    if (admin != null) return { owner_user_id: admin, source: 'floor', route_id: null, reason: `hard floor (${floorKind ?? floorCat}) goes to the workspace admin` }
    return fallback('hard floor with no workspace admin')
  }
  for (const r of [kindRoute, catRoute]) {
    if (r && validOwner(db, r.owner_user_id, workspace)) {
      return { owner_user_id: r.owner_user_id, source: 'route', route_id: r.id, reason: `${r.match_type} ${r.match_value}` }
    }
  }
  return fallback('no matching route')
}

interface DecisionOwnerRow {
  id: number
  workspace: string
  state: string
  context: string
  question: string
  options: string
  recommended_why: string | null
  owner_user_id: number | null
  owner_source: string | null
}

function sqlNow(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19)
}

/**
 * Assign the owner of ONE open decision (raise time, and lazily). Never moves
 * an escalated or manually set owner. Returns the resolution written, or null
 * when routing is off / nothing changed.
 */
export function assignDecisionOwner(db: Database.Database, decisionId: number): OwnerResolution | null {
  if (!decisionRoutingEnabled(db)) return null
  if (!hasColumn(db, 'decisions', 'owner_source')) return null
  const row = db.prepare('SELECT id, workspace, state, context, question, options, recommended_why, owner_user_id, owner_source FROM decisions WHERE id = ?')
    .get(decisionId) as DecisionOwnerRow | undefined
  if (!row || row.state !== 'open') return null
  if (row.owner_source === 'escalated' || row.owner_source === 'manual' || row.owner_user_id != null) return null
  let options: unknown = []
  try { options = JSON.parse(row.options || '[]') } catch { options = [] }
  const res = resolveDecisionOwner(db, row.workspace, classifyDecision({ context: row.context, question: row.question, options, recommended_why: row.recommended_why }))
  if (res.owner_user_id == null && row.owner_source === 'fallback') return null
  db.prepare(
    `UPDATE decisions SET owner_user_id = ?, owner_source = ?, owner_route_id = ?, owner_assigned_at = ?
      WHERE id = ? AND state = 'open' AND owner_user_id IS NULL AND COALESCE(owner_source, '') NOT IN ('escalated', 'manual')`,
  ).run(res.owner_user_id, res.source, res.route_id, res.owner_user_id != null ? sqlNow() : null, decisionId)
  return res
}

/**
 * Lazy pass: open decisions with no owner in a workspace that has routes get
 * one now (rows raised before the route existed, or while routing was off).
 */
export function assignMissingOwners(db: Database.Database): number {
  if (!decisionRoutingEnabled(db)) return 0
  if (!hasColumn(db, 'decisions', 'owner_source') || !hasTable(db, 'decision_owner_routes')) return 0
  const rows = db.prepare(
    `SELECT d.id FROM decisions d
      WHERE d.state = 'open' AND d.owner_user_id IS NULL AND COALESCE(d.owner_source, '') NOT IN ('escalated', 'manual')
        AND EXISTS (SELECT 1 FROM decision_owner_routes r WHERE r.workspace = d.workspace)
      ORDER BY d.id LIMIT 500`,
  ).all() as { id: number }[]
  let n = 0
  for (const r of rows) {
    const res = assignDecisionOwner(db, r.id)
    if (res?.owner_user_id != null) n++
  }
  return n
}

// ── answering ────────────────────────────────────────────────────────────────

export type OwnerAnswerRule = 'unrouted' | 'owner' | 'override' | 'denied'

/**
 * The owner part of "may this person answer?", on top of the existing card /
 * loop rule. `unrouted` = routing off or no owner: the old rule decides alone.
 * `owner` = the viewer owns it (a member owner may answer even without owning
 * the card). `override` = an install admin answering someone else's decision
 * (allowed, logged). `denied` = anyone else.
 */
export function ownerAnswerRule(db: Database.Database, decisionId: number, user: { id: number; role: string }): OwnerAnswerRule {
  if (!decisionRoutingEnabled(db) || !hasColumn(db, 'decisions', 'owner_user_id')) return 'unrouted'
  const r = db.prepare('SELECT owner_user_id FROM decisions WHERE id = ?').get(decisionId) as { owner_user_id: number | null } | undefined
  if (!r || r.owner_user_id == null) return 'unrouted'
  if (Number(r.owner_user_id) === user.id) return 'owner'
  return user.role === 'admin' ? 'override' : 'denied'
}

/** An admin answered a decision someone else owns: one thread line. Never throws. */
export function noteOwnerOverride(db: Database.Database, decisionId: number, by: string): void {
  try {
    const r = db.prepare('SELECT owner_user_id FROM decisions WHERE id = ?').get(decisionId) as { owner_user_id: number | null } | undefined
    const owner = usernameOf(db, r?.owner_user_id) ?? 'its owner'
    db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)")
      .run(decisionId, `Admin override: ${by} answered this decision, which is owned by ${owner}.`)
  } catch (err) {
    console.warn('[decision-routing] could not note an owner override:', err instanceof Error ? err.message : String(err))
  }
}

// ── escalation ───────────────────────────────────────────────────────────────

function parseSqlTime(s: string | null | undefined): number | null {
  if (!s) return null
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/**
 * Move every open, route-owned decision that waited longer than its route's
 * `escalate_after_hours` to the escalation person (else the workspace admin).
 * ONCE per decision (`escalated_at`), never answers it. Returns the moved ids.
 */
export function escalateOverdueDecisions(db: Database.Database, nowMs = Date.now()): number[] {
  if (!decisionRoutingEnabled(db)) return []
  if (!hasColumn(db, 'decisions', 'escalated_at') || !hasTable(db, 'decision_owner_routes')) return []
  const rows = db.prepare(
    `SELECT d.id, d.workspace, d.owner_user_id, d.owner_assigned_at, d.created_at, r.escalate_after_hours, r.escalate_to_user_id
       FROM decisions d JOIN decision_owner_routes r ON r.id = d.owner_route_id
      WHERE d.state = 'open' AND d.escalated_at IS NULL AND d.owner_source = 'route'
        AND r.escalate_after_hours IS NOT NULL AND r.escalate_after_hours > 0`,
  ).all() as Array<{ id: number; workspace: string; owner_user_id: number | null; owner_assigned_at: string | null; created_at: string; escalate_after_hours: number; escalate_to_user_id: number | null }>
  const moved: number[] = []
  for (const r of rows) {
    const since = parseSqlTime(r.owner_assigned_at) ?? parseSqlTime(r.created_at)
    if (since == null || nowMs - since < r.escalate_after_hours * 3_600_000) continue
    const target = r.escalate_to_user_id != null && validOwner(db, r.escalate_to_user_id, r.workspace)
      ? r.escalate_to_user_id
      : workspaceAdmin(db, r.workspace)
    const from = usernameOf(db, r.owner_user_id) ?? 'its owner'
    const to = target != null ? usernameOf(db, target) ?? `user ${target}` : null
    const tx = db.transaction(() => {
      const res = db.prepare(
        `UPDATE decisions SET owner_user_id = COALESCE(?, owner_user_id), owner_source = 'escalated', escalated_at = ?, updated_at = datetime('now')
          WHERE id = ? AND state = 'open' AND escalated_at IS NULL`,
      ).run(target, sqlNow(nowMs), r.id)
      if (!res.changes) return false
      const hours = Number.isInteger(r.escalate_after_hours) ? String(r.escalate_after_hours) : r.escalate_after_hours.toFixed(1)
      const body = to && target !== r.owner_user_id
        ? `Escalated: not answered within ${hours} hours, so it moved from ${from} to ${to}. Nothing was answered or sent.`
        : `Escalated: not answered within ${hours} hours. It stays with ${from}. Nothing was answered or sent.`
      db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)").run(r.id, body)
      return true
    })
    if (tx()) moved.push(r.id)
  }
  if (moved.length) noteDecisionsChanged(db, moved)
  return moved
}

// ── queue filter ─────────────────────────────────────────────────────────────

export type OwnerScope = 'mine' | 'all'

/**
 * The owner part of the queue filter, as SQL over `d` = decisions. `base` is
 * the viewer's existing visibility condition (without a leading AND), empty for
 * an admin. Routing off = `base` unchanged.
 *   member: decisions they own, plus today's view of the unowned ones;
 *   admin:  own + unowned ("Mine", the default) or everything ("All").
 */
export function ownerQueueFilter(
  db: Database.Database,
  viewer: { id: number; role: string },
  base: { sql: string; args: unknown[] },
  scope: OwnerScope = 'mine',
): { sql: string; args: unknown[] } {
  if (!decisionRoutingEnabled(db) || !hasColumn(db, 'decisions', 'owner_user_id')) return base
  if (viewer.role === 'admin') {
    if (scope === 'all') return base
    return { sql: '(d.owner_user_id IS NULL OR d.owner_user_id = ?)', args: [viewer.id] }
  }
  return {
    sql: `(d.owner_user_id = ? OR (d.owner_user_id IS NULL AND ${base.sql || '1 = 1'}))`,
    args: [viewer.id, ...base.args],
  }
}

/** What the queue shows about a decision's owner. Null when routing is off or it has none. */
export interface DecisionOwnerView {
  user_id: number | null
  username: string | null
  source: OwnerSource
  assigned_at: string | null
  escalated_at: string | null
}

export function decisionOwnerView(db: Database.Database, row: { owner_user_id?: number | null; owner_source?: string | null; owner_assigned_at?: string | null; escalated_at?: string | null }): DecisionOwnerView | null {
  if (!row.owner_source || row.owner_user_id == null) return null
  if (!decisionRoutingEnabled(db)) return null
  return {
    user_id: row.owner_user_id,
    username: usernameOf(db, row.owner_user_id),
    source: row.owner_source as OwnerSource,
    assigned_at: row.owner_assigned_at ?? null,
    escalated_at: row.escalated_at ?? null,
  }
}
