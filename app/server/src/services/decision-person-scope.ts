/**
 * obj 905148 — whose decision is it? The Needs you queue and the ONE shared
 * count (services/needs-you-count.ts) are for the signed-in person.
 *
 * WHY. An install admin's default queue listed every open decision of every
 * person (decision #2220 on a card assigned to Casey sat in admin Operator's stack),
 * so the badge counted other people's work as "needs you".
 *
 * THE RULE (built here as SQL, so the API never returns someone else's
 * decision to a person who is not an install admin):
 *
 *   Mine  a decision is mine when
 *           - I am the person explicitly asked (its routed owner, while
 *             decision routing is on, obj 904837), or
 *           - nobody was explicitly asked and it is on a card I started or am
 *             assigned to, or on a goal (loop) I started.
 *         For an install admin the assignee wins: a card assigned to a person
 *         is that person's, whoever started it (the name "All" shows on it),
 *         and a card assigned to nobody is its starter's. An install admin's
 *         Mine also holds every decision with NO person on it at all
 *         ("Unassigned": no starter, no assignee, no asked person), so nothing
 *         is hidden from everyone. A card decision is judged by its card
 *         alone, a goal-only decision by who started the goal.
 *         A workspace admin (a member, not an install admin) also sees the
 *         goal-only decisions of their workspace that have no person on them.
 *   All   install admins only: every open decision, each with its person's name.
 *         A member's `?owner=all` is answered with Mine.
 *
 * "A person" is a `users` row that is not an agent identity (`kind = 'person'`,
 * or no kind column). A card started by an agent identity and assigned to
 * nobody is Unassigned.
 *
 * No table or column is added: it reads `objectives.created_by`,
 * `objectives.assigned_user_id`, `objective_assignees`, `loops.requested_by_user_id`
 * and (routing on) `decisions.owner_user_id`.
 *
 * Expects `d` = decisions, `o` = LEFT JOIN objectives, `l` = LEFT JOIN loops.
 */
import type Database from 'better-sqlite3'
import type { DecisionPerson } from '@operationkit/shared'
import { decisionRoutingEnabled, type OwnerScope } from './decision-routing.js'
import { FALLBACK_STAMP, STAMP_SOURCES_SQL, isStampSource, routedOwnerSql } from './decision-owner-sources.js'

function hasTable(db: Database.Database, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  } catch {
    return false
  }
}

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

interface Shape {
  routing: boolean
  userKind: boolean
  assignees: boolean
  userWorkspaces: boolean
  /** obj 905164: the row carries the human owner stamped at creation. */
  stamp: boolean
  /** obj 905164: `objectives.created_by_source` marks a starter the server filled in as an admin fallback. */
  starterSource: boolean
}

function shapeOf(db: Database.Database): Shape {
  return {
    routing: decisionRoutingEnabled(db) && hasColumn(db, 'decisions', 'owner_user_id'),
    userKind: hasColumn(db, 'users', 'kind'),
    assignees: hasTable(db, 'objective_assignees'),
    userWorkspaces: hasTable(db, 'user_workspaces'),
    starterSource: hasColumn(db, 'objectives', 'created_by_source'),
    stamp: hasColumn(db, 'decisions', 'owner_user_id') && hasColumn(db, 'decisions', 'owner_source'),
  }
}

/** SQL: `col` names a real person (never an agent identity, never a deleted user). */
function isPerson(s: Shape, col: string, alias: string): string {
  const kind = s.userKind ? ` AND COALESCE(${alias}.kind, 'person') = 'person'` : ''
  return `EXISTS (SELECT 1 FROM users ${alias} WHERE ${alias}.id = ${col}${kind})`
}

/** SQL + args: the card is one this user started or is assigned to. */
function cardOwn(s: Shape, userId: number): { sql: string; args: unknown[] } {
  const parts = ['o.created_by = ?', 'o.assigned_user_id = ?']
  const args: unknown[] = [userId, userId]
  if (s.assignees) {
    parts.push('EXISTS (SELECT 1 FROM objective_assignees a WHERE a.objective_id = o.id AND a.user_id = ?)')
    args.push(userId)
  }
  return { sql: `(${parts.join(' OR ')})`, args }
}

/** SQL: no person is assigned to the card. No args. */
function cardNoAssigneeSql(s: Shape): string {
  const parts = [`NOT ${isPerson(s, 'o.assigned_user_id', 'pu2')}`]
  if (s.assignees) {
    const kind = s.userKind ? " AND COALESCE(pu3.kind, 'person') = 'person'" : ''
    parts.push(`NOT EXISTS (SELECT 1 FROM objective_assignees pa JOIN users pu3 ON pu3.id = pa.user_id WHERE pa.objective_id = o.id${kind})`)
  }
  return `(${parts.join(' AND ')})`
}

/**
 * SQL (leading AND, or ''): the card's starter is a real one. A starter the
 * server filled in at boot as an admin fallback (obj 905164) is nobody, so the
 * card stays Unassigned for every admin instead of becoming the first admin's.
 */
function realStarterSql(s: Shape): string {
  return s.starterSource ? ` AND COALESCE(o.created_by_source, '') != '${FALLBACK_STAMP}'` : ''
}

/** SQL: no person started the card and none is assigned to it. No args. */
function cardNobodySql(s: Shape): string {
  return `(NOT (${isPerson(s, 'o.created_by', 'pu1')}${realStarterSql(s)}) AND ${cardNoAssigneeSql(s)})`
}

/**
 * SQL + args: the card is this install admin's. The assignee wins: a card
 * assigned to a person is that person's, whoever started it; a card assigned
 * to nobody is its starter's. (The server gives a card with no recorded starter
 * to the first admin at boot, db/schema/workspaces.ts, so "started by" alone
 * would put other people's assigned cards back in that admin's Mine.)
 */
function cardAdminOwn(s: Shape, userId: number): { sql: string; args: unknown[] } {
  const assigned = ['o.assigned_user_id = ?']
  const args: unknown[] = [userId]
  if (s.assignees) {
    assigned.push('EXISTS (SELECT 1 FROM objective_assignees a WHERE a.objective_id = o.id AND a.user_id = ?)')
    args.push(userId)
  }
  return { sql: `(${assigned.join(' OR ')} OR (o.created_by = ?${realStarterSql(s)} AND ${cardNoAssigneeSql(s)}))`, args: [...args, userId] }
}

/**
 * obj 905164: the decision's card no longer exists, so the card cannot say whose
 * it is. The owner stamped on the row at creation answers instead.
 */
const CARD_GONE_SQL = '(d.objective_id IS NOT NULL AND o.id IS NULL)'

/** SQL: the row has a stamped person (never the admin fallback, which stays Unassigned). No args. */
function stampedPersonSql(s: Shape): string {
  return `(d.owner_source IN (${STAMP_SOURCES_SQL}) AND d.owner_source != '${FALLBACK_STAMP}' AND ${isPerson(s, 'd.owner_user_id', 'pu7')})`
}

/** SQL: nobody is on this decision (card: no starter, no assignee; goal-only: no starter). No args. */
function nobodySql(s: Shape): string {
  const card = s.stamp ? `(CASE WHEN ${CARD_GONE_SQL} THEN NOT ${stampedPersonSql(s)} ELSE ${cardNobodySql(s)} END)` : cardNobodySql(s)
  return `(CASE WHEN d.objective_id IS NULL THEN NOT ${isPerson(s, 'l.requested_by_user_id', 'pu5')} ELSE ${card} END)`
}

/** SQL + args: a live card's own rule, or the stamped owner when the card is gone. */
function cardOrStamp(s: Shape, own: { sql: string; args: unknown[] }, userId: number): { sql: string; args: unknown[] } {
  if (!s.stamp) return own
  return {
    sql: `(CASE WHEN ${CARD_GONE_SQL} THEN (d.owner_user_id = ? AND ${stampedPersonSql(s)}) ELSE ${own.sql} END)`,
    args: [userId, ...own.args],
  }
}

/**
 * The queue filter for this viewer, as a condition without a leading AND
 * ('' = everything, an install admin's "All").
 */
export function personQueueFilter(
  db: Database.Database,
  viewer: { id: number; role: string },
  scope: OwnerScope = 'mine',
): { sql: string; args: unknown[] } {
  const s = shapeOf(db)
  const admin = viewer.role === 'admin'
  if (admin && scope === 'all') return { sql: '', args: [] }

  let inner: { sql: string; args: unknown[] }
  if (admin) {
    const own = cardOrStamp(s, cardAdminOwn(s, viewer.id), viewer.id)
    inner = {
      sql: `((CASE WHEN d.objective_id IS NULL THEN l.requested_by_user_id = ? ELSE ${own.sql} END) OR ${nobodySql(s)})`,
      args: [viewer.id, ...own.args],
    }
  } else {
    const own = cardOrStamp(s, cardOwn(s, viewer.id), viewer.id)
    // A workspace admin keeps the goal-only decisions of their workspace that no person started.
    const wsAdmin = s.userWorkspaces
      ? ` OR (NOT ${isPerson(s, 'l.requested_by_user_id', 'pu6')} AND EXISTS (SELECT 1 FROM user_workspaces uw WHERE uw.user_id = ? AND uw.workspace = l.workspace AND uw.role = 'admin'))`
      : ''
    inner = {
      sql: `(CASE WHEN d.objective_id IS NULL THEN (l.requested_by_user_id = ?${wsAdmin}) ELSE ${own.sql} END)`,
      args: [viewer.id, ...(wsAdmin ? [viewer.id] : []), ...own.args],
    }
  }
  if (!s.routing) return inner
  // Routing on: an explicitly asked person owns the decision alone. A stamped
  // human owner (obj 905164) is not "asked": the card and goal rule still decides.
  const routed = routedOwnerSql('d')
  return {
    sql: `((${routed} AND d.owner_user_id = ?) OR (NOT ${routed} AND ${inner.sql}))`,
    args: [viewer.id, ...inner.args],
  }
}

/**
 * The person a queued decision belongs to, for the name on each row of an
 * admin's "All" view: the person explicitly asked, else the card's assignee,
 * else who started the card; for a goal-only decision, who started the goal.
 * Null = Unassigned.
 * Never throws.
 */
export function decisionPersonOf(db: Database.Database, decisionId: number): DecisionPerson | null {
  try {
    const s = shapeOf(db)
    const ownerCol = s.stamp ? 'd.owner_user_id' : 'NULL'
    const sourceCol = s.stamp ? 'd.owner_source' : 'NULL'
    const r = db
      .prepare(
        `SELECT ${ownerCol} AS owner, ${sourceCol} AS owner_source, o.id AS card_id, d.objective_id AS objective_id, o.assigned_user_id AS assigned, o.created_by AS started, ${s.starterSource ? 'o.created_by_source' : 'NULL'} AS started_source,
                l.requested_by_user_id AS goal_started
           FROM decisions d
           LEFT JOIN objectives o ON o.id = d.objective_id
           LEFT JOIN loops l ON l.id = d.loop_id
          WHERE d.id = ?`,
      )
      .get(decisionId) as { owner: number | null; owner_source: string | null; card_id: number | null; objective_id: number | null; assigned: number | null; started: number | null; started_source: string | null; goal_started: number | null } | undefined
    if (!r) return null
    const stamped = isStampSource(r.owner_source)
    const candidates: Array<{ id: number | null; source: DecisionPerson['source'] }> = []
    // Routing on: the person explicitly asked comes first (a stamp is not "asked").
    if (s.routing && !stamped) candidates.push({ id: r.owner, source: 'asked' })
    if (r.objective_id != null) {
      candidates.push({ id: r.assigned, source: 'assigned' })
      if (s.assignees) {
        const rows = db.prepare('SELECT user_id FROM objective_assignees WHERE objective_id = ? ORDER BY user_id').all(r.objective_id) as Array<{ user_id: number }>
        for (const a of rows) candidates.push({ id: a.user_id, source: 'assigned' })
      }
      if (r.started_source !== FALLBACK_STAMP) candidates.push({ id: r.started, source: 'started' })
      // obj 905164: the card is gone, so the owner stamped at creation names the person.
      if (r.card_id == null && stamped && r.owner_source !== FALLBACK_STAMP) candidates.push({ id: r.owner, source: 'stamped' })
    } else {
      candidates.push({ id: r.goal_started, source: 'goal' })
    }
    const kindCol = s.userKind ? ', kind' : ''
    const load = db.prepare(`SELECT id, username${kindCol} FROM users WHERE id = ?`)
    for (const c of candidates) {
      if (c.id == null) continue
      const u = load.get(c.id) as { id: number; username: string; kind?: string | null } | undefined
      if (!u || (u.kind ?? 'person') !== 'person') continue
      return { user_id: u.id, username: u.username, source: c.source }
    }
    return null
  } catch {
    return null
  }
}
