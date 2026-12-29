/**
 * obj 905164 — every decision row carries its human owner, and where that
 * owner came from, from the moment it is created.
 *
 * WHY. A decision's person was worked out at read time from its card and goal
 * (services/decision-person-scope.ts). A decision whose card was deleted, or
 * that was raised by an automatic wake with no person on it, had nobody. The
 * stamp is written once, at creation, whether decision routing is on or off.
 *
 * THE ORDER (first real person wins; "a person" is a `users` row that is not
 * an agent identity):
 *   1. `chat`            the person the bot is acting for in chat
 *   2. `assignee`        the card's assignee
 *   3. `starter`         who started the card (not a boot-time admin fallback)
 *   4. `goal_requester`  who asked for the goal (loop)
 *   5. `wake`            the wake card's owner, or the wake thread's person
 *   6. `admin_fallback`  the workspace admin, marked as a fallback
 *
 * HOW IT SITS WITH ROUTING (obj 904837). `decisions.owner_user_id` +
 * `owner_source` are the same columns routing writes. Routing's sources
 * (`route`, `floor`, `escalated`, `manual`) mean "this person was explicitly
 * asked" and keep every rule they had. The sources here are STAMPS: routing
 * may replace a stamp with a routed owner, the answer rule and the queue treat
 * a stamped row exactly as an unrouted one, and the queue falls back to the
 * stamp only when the live card can no longer say whose it is (card deleted).
 * An `admin_fallback` stamp never makes a decision one admin's alone: it stays
 * Unassigned for every admin (decision #2411).
 */
import type Database from 'better-sqlite3'
import { workspaceAdmin } from './decision-routing.js'
import { FALLBACK_STAMP, type StampSource } from './decision-owner-sources.js'

export { STAMP_SOURCES, STAMP_SOURCES_SQL, FALLBACK_STAMP, routedOwnerSql, isStampSource, type StampSource } from './decision-owner-sources.js'

export interface OwnerStamp {
  owner_user_id: number | null
  source: StampSource | null
}

export interface OwnerStampInput {
  objectiveId: number | null
  loopId: number | null
  workspace: string
  /** The person the bot is acting for in chat (a typed turn). */
  chatUserId?: number | null
  /** The wake card's owner, or the wake thread's person. */
  wakeUserId?: number | null
}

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

/** Is this id a real person (never an agent identity, never a deleted user)? */
export function isPersonUser(db: Database.Database, id: number | null | undefined): id is number {
  if (id == null || !Number.isInteger(Number(id))) return false
  try {
    const kindCol = hasColumn(db, 'users', 'kind') ? ', kind' : ''
    const u = db.prepare(`SELECT id${kindCol} FROM users WHERE id = ?`).get(Number(id)) as { id: number; kind?: string | null } | undefined
    return !!u && (u.kind ?? 'person') === 'person'
  } catch {
    return false
  }
}

interface CardPeople { assigned: number | null; started: number | null; startedSource: string | null }

function cardPeople(db: Database.Database, objectiveId: number): { card: CardPeople | null; assignees: number[] } {
  let card: CardPeople | null = null
  try {
    const src = hasColumn(db, 'objectives', 'created_by_source') ? 'created_by_source' : 'NULL'
    card = (db.prepare(`SELECT assigned_user_id AS assigned, created_by AS started, ${src} AS startedSource FROM objectives WHERE id = ?`).get(objectiveId) as CardPeople | undefined) ?? null
  } catch {
    card = null
  }
  let assignees: number[] = []
  if (hasTable(db, 'objective_assignees')) {
    try {
      assignees = (db.prepare('SELECT user_id FROM objective_assignees WHERE objective_id = ? ORDER BY user_id').all(objectiveId) as Array<{ user_id: number }>).map(r => r.user_id)
    } catch {
      assignees = []
    }
  }
  return { card, assignees }
}

/**
 * The person a card belongs to: its assignee, else who started it. A starter
 * the server filled in at boot as an admin fallback is not a real starter.
 */
export function cardHumanOwner(db: Database.Database, objectiveId: number | null | undefined): { user_id: number; source: 'assignee' | 'starter' } | null {
  if (objectiveId == null) return null
  const { card, assignees } = cardPeople(db, objectiveId)
  for (const id of [card?.assigned ?? null, ...assignees]) {
    if (isPersonUser(db, id)) return { user_id: id, source: 'assignee' }
  }
  if (card && card.startedSource !== FALLBACK_STAMP && isPersonUser(db, card.started)) return { user_id: card.started, source: 'starter' }
  return null
}

/** The human owner of a decision being created, and where that owner came from. Never throws. */
export function resolveHumanOwner(db: Database.Database, input: OwnerStampInput): OwnerStamp {
  try {
    if (isPersonUser(db, input.chatUserId)) return { owner_user_id: input.chatUserId, source: 'chat' }
    const card = cardHumanOwner(db, input.objectiveId)
    if (card) return { owner_user_id: card.user_id, source: card.source }
    if (input.loopId != null && hasTable(db, 'loops')) {
      const l = db.prepare('SELECT requested_by_user_id FROM loops WHERE id = ?').get(input.loopId) as { requested_by_user_id: number | null } | undefined
      if (isPersonUser(db, l?.requested_by_user_id)) return { owner_user_id: l?.requested_by_user_id as number, source: 'goal_requester' }
    }
    if (isPersonUser(db, input.wakeUserId)) return { owner_user_id: input.wakeUserId, source: 'wake' }
    const admin = workspaceAdmin(db, input.workspace)
    if (admin != null) return { owner_user_id: admin, source: FALLBACK_STAMP }
  } catch (err) {
    console.warn('[decision-owner-stamp] could not resolve a human owner:', err instanceof Error ? err.message : String(err))
  }
  return { owner_user_id: null, source: null }
}

/**
 * Write the stamp on a decision row that has no owner yet. Runs inside the
 * raise transaction, so the row never exists without it. Returns what was
 * written.
 */
export function stampDecisionOwner(db: Database.Database, decisionId: number, input: OwnerStampInput): OwnerStamp {
  const stamp = resolveHumanOwner(db, input)
  if (stamp.owner_user_id == null || !hasColumn(db, 'decisions', 'owner_source')) return { owner_user_id: null, source: null }
  db.prepare(
    `UPDATE decisions SET owner_user_id = ?, owner_source = ?, owner_assigned_at = datetime('now')
      WHERE id = ? AND owner_user_id IS NULL`,
  ).run(stamp.owner_user_id, stamp.source, decisionId)
  return stamp
}

/**
 * The person behind an automatic wake: the wake card's owner (assignee, else a
 * real starter), else the wake thread's person. Null when neither is a person.
 */
export function wakeGoalRequester(db: Database.Database, wakeCardId: number | null | undefined, threadUserId: number | null | undefined): number | null {
  const card = wakeCardId != null && wakeCardId > 0 ? cardHumanOwner(db, wakeCardId) : null
  if (card) return card.user_id
  return isPersonUser(db, threadUserId) ? threadUserId : null
}

/** `wakeGoalRequester` for a chat-bot wake turn (card wake or bot-to-bot wake). */
export function wakePersonOf(db: Database.Database, ctx: { userId: number; cardWake?: { objectiveId: number } | null }): number | null {
  return wakeGoalRequester(db, ctx.cardWake?.objectiveId ?? null, ctx.userId)
}
