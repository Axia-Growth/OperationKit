/**
 * obj 904931 — the ONE "Needs you" count.
 *
 * Before this, four places each ran their own query and showed four different
 * numbers (admin's design review, 2026-12-22: sidebar 6, Board 59 + 503,
 * Goals 39, Notifications 60). Now there is one function. It answers for the
 * signed-in person and one workspace scope (or every workspace they can see),
 * in three parts:
 *
 *   decisions  the true human blockers the badge has counted since L-27 C4
 *              (decision #457): open decisions this person may answer
 *              (`decisionQueueEntries`: an answered or delivered decision is no
 *              longer `open`, so it is never counted, L-34) plus Needs access,
 *              blocking card asks and goals no bot could unstick
 *              (`listHumanBlockers`).
 *   cards      cards to sign off: top-level, non-routine `review` cards with
 *              nobody working on them, in the Board's Needs you or Ready for
 *              review lane (shared `boardLaneOf`), that are not already counted
 *              under decisions and have no open decision of their own.
 *   goals      goals to close: loops in review this person may close
 *              (`closableReviewLoops`).
 *
 * The rows ARE the count: every part's number is `rows.length` of the list the
 * same call returns, so a surface that links to a part's list can never show a
 * different number from the list. No surface keeps its own query.
 */
import type Database from 'better-sqlite3'
import {
  NEEDS_YOU_LABELS,
  NEEDS_YOU_PARTS,
  boardLaneOf,
  formatLoopId,
  needsYouBadgeCount,
  needsYouTotal,
  type NeedsYouBotSplit,
  type NeedsYouCountResponse,
  type NeedsYouPart,
  type NeedsYouParts,
  type NeedsYouRow,
  type Objective,
} from '@operationkit/shared'
import { decisionQueueEntries, type QueueViewer } from './decision-queue.js'
import { listHumanBlockers } from './needs-you-blockers.js'
import { openAnswerableDecisionIdsByCard } from './decisions.js'
import { LIST_FROM, LIST_SELECT, mapObjective } from './objectives-helpers.js'
import { closableReviewLoops } from './loops/feed.js'
import { loopsEnabled } from './loops/core.js'
import { membershipsOf, type LoopViewer } from './loops/access.js'

export interface NeedsYouAgent {
  slug: string
  name: string
  aliases?: string[]
}

/** Map a raw bot key (slug, name or alias) onto an installed chat bot's slug, or null. */
export function buildAgentSlugResolver(agents: NeedsYouAgent[]): (raw: string | null | undefined) => string | null {
  const bySlug = new Set(agents.map(a => a.slug))
  const bySlugLower = new Map(agents.map(a => [a.slug.trim().toLowerCase(), a.slug]))
  const byName = new Map(agents.map(a => [a.name.trim().toLowerCase(), a.slug]))
  const byAlias = new Map<string, string>()
  for (const a of agents) {
    for (const al of a.aliases ?? []) {
      const k = al.trim().toLowerCase()
      if (k && !byAlias.has(k)) byAlias.set(k, a.slug)
    }
  }
  return raw => {
    const trimmed = raw?.trim() ?? ''
    if (!trimmed) return null
    const low = trimmed.toLowerCase()
    return bySlug.has(trimmed) ? trimmed : bySlugLower.get(low) ?? byName.get(low) ?? byAlias.get(low) ?? null
  }
}

/** At most this many cards to sign off are read (newest first); far above any real board. */
export const SIGN_OFF_SCAN_CAP = 5000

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

/**
 * Which cards this person sees: an admin every card; a member the cards they
 * created or are assigned to, plus every card of a workspace where their
 * membership reads "all". The same rule as the blocked-card list.
 */
function cardVisibility(db: Database.Database, viewer: QueueViewer): { sql: string; args: unknown[] } {
  if (viewer.role === 'admin') return { sql: '', args: [] }
  const parts = ['o.created_by = ?', 'o.assigned_user_id = ?']
  const args: unknown[] = [viewer.id, viewer.id]
  if (hasTable(db, 'objective_assignees')) {
    parts.push('EXISTS (SELECT 1 FROM objective_assignees oa WHERE oa.objective_id = o.id AND oa.user_id = ?)')
    args.push(viewer.id)
  }
  if (hasTable(db, 'user_workspaces') && hasColumn(db, 'user_workspaces', 'objective_visibility')) {
    parts.push("EXISTS (SELECT 1 FROM user_workspaces uw WHERE uw.user_id = ? AND uw.workspace = o.workspace AND uw.objective_visibility = 'all')")
    args.push(viewer.id)
  }
  return { sql: ` AND (${parts.join(' OR ')})`, args }
}

/**
 * Cards to sign off. `skip` = cards already counted under decisions (a card is
 * counted once). A card with an open decision of its own is a decision, never a
 * sign-off, whoever may answer it.
 */
function signOffRows(db: Database.Database, viewer: QueueViewer, workspace: string | null, skip: ReadonlySet<number>): NeedsYouRow[] {
  if (!hasTable(db, 'objectives')) return []
  const vis = cardVisibility(db, viewer)
  let rows: Objective[] = []
  try {
    rows = db
      .prepare(
        `SELECT ${LIST_SELECT} FROM ${LIST_FROM}
          WHERE o.status = 'review' AND o.deleted_at IS NULL
            AND (o.session_id IS NULL OR o.session_id = '')
            AND o.routine_id IS NULL
            AND (o.parent_id IS NULL OR NOT EXISTS (
                  SELECT 1 FROM objectives p
                   WHERE p.id = o.parent_id AND p.deleted_at IS NULL AND p.status NOT IN ('done', 'cancelled')))
            ${vis.sql}${workspace ? ' AND o.workspace = ?' : ''}
          ORDER BY o.updated_at DESC, o.id DESC
          LIMIT ${SIGN_OFF_SCAN_CAP}`,
      )
      .all(...vis.args, ...(workspace ? [workspace] : [])) as Objective[]
  } catch {
    return []
  }
  const candidates = rows.filter(r => !skip.has(r.id))
  if (candidates.length === 0) return []
  let withDecision = new Map<number, number[]>()
  try { withDecision = openAnswerableDecisionIdsByCard(db, candidates.map(r => r.id)) } catch { /* no decisions table */ }
  const openIds = new Set(withDecision.keys())
  const out: NeedsYouRow[] = []
  for (const r of candidates) {
    if (openIds.has(r.id)) continue
    const card = mapObjective(r, undefined, { openDecisionIds: openIds })
    const lane = boardLaneOf(card)
    if (lane !== 'needs' && lane !== 'ready') continue
    const raw = r as unknown as { owner_bot?: string | null; agent_context?: string | null }
    out.push({
      key: `card:${r.id}`,
      part: 'cards',
      kind: 'card',
      id: r.id,
      title: r.title,
      workspace: r.workspace ?? '',
      bot: raw.owner_bot || (raw.agent_context && raw.agent_context !== 'general' ? raw.agent_context : null) || null,
      objective_id: r.id,
      note: lane === 'ready' ? 'Ready for review' : 'Needs a look before it can close',
    })
  }
  return out
}

function goalRows(db: Database.Database, viewer: QueueViewer, workspace: string | null): NeedsYouRow[] {
  if (!hasTable(db, 'loops')) return []
  try {
    if (!loopsEnabled(db)) return []
  } catch {
    return []
  }
  let memberships: ReturnType<typeof membershipsOf> = []
  if (viewer.role !== 'admin') {
    try { memberships = membershipsOf(db, viewer.id) } catch { memberships = [] }
  }
  const lv: LoopViewer = { userId: viewer.id, role: viewer.role, memberships, allow: null, bot: null }
  try {
    return closableReviewLoops(db, lv, workspace ?? undefined).map(l => ({
      key: `goal:${l.id}`,
      part: 'goals' as const,
      kind: 'goal' as const,
      id: l.id,
      title: `${formatLoopId(l.id)} ${l.title}`,
      workspace: l.workspace,
      bot: l.owner_bot || null,
      loop_id: l.id,
      note: 'Ready to close',
    }))
  } catch {
    return []
  }
}

export interface NeedsYouCount {
  workspace: string | null
  total: number
  parts: NeedsYouParts
  rows: Record<NeedsYouPart, NeedsYouRow[]>
}

/**
 * THE count. `viewer.ownerScope` (decision routing, obj 904837) narrows an
 * admin's decisions to "Mine" by default, exactly as the Needs you page does.
 */
export async function needsYouCount(
  db: Database.Database,
  viewer: QueueViewer,
  opts: { workspace?: string | null } = {},
): Promise<NeedsYouCount> {
  const workspace = opts.workspace && opts.workspace !== 'all' ? opts.workspace : null

  const entries = decisionQueueEntries(db, viewer, { workspace })
  const blockers = await listHumanBlockers(db, { id: viewer.id, role: viewer.role }, { workspace })
  const decisions: NeedsYouRow[] = [
    ...entries.map(e => ({
      key: `decision:${e.id}`,
      part: 'decisions' as const,
      kind: 'decision' as const,
      id: e.id,
      title: e.question,
      workspace: e.workspace,
      bot: e.bot,
      objective_id: e.objective_id,
      loop_id: e.loop_id,
      note: 'Needs a decision',
    })),
    ...blockers.accessNeeds.map((a, i) => ({
      key: `access:${a.objective_id}:${a.decision_id ?? 'card'}:${i}`,
      part: 'decisions' as const,
      kind: 'access' as const,
      id: a.objective_id,
      title: a.title,
      workspace: a.workspace,
      bot: a.bot ?? null,
      objective_id: a.objective_id,
      note: 'Needs access',
    })),
    ...blockers.cards.map(c => ({
      key: `blocked-card:${c.id}`,
      part: 'decisions' as const,
      kind: 'blocked_card' as const,
      id: c.id,
      title: c.title,
      workspace: c.workspace,
      bot: c.bot ?? null,
      objective_id: c.id,
      note: c.needs_secret_names?.length ? 'Missing secret' : (NEEDS_YOU_LABELS[c.reasons[0]] ?? 'Blocked'),
    })),
    ...blockers.loops.map(l => ({
      key: `blocked-goal:${l.id}`,
      part: 'decisions' as const,
      kind: 'blocked_goal' as const,
      id: l.id,
      title: `${l.ref} ${l.title}`,
      workspace: l.workspace,
      bot: l.owner_bot || null,
      loop_id: l.id,
      note: l.reason?.trim() || 'No bot could unstick it',
    })),
  ]

  // A card is counted once: anything already under decisions is not a sign-off too.
  const counted = new Set<number>()
  for (const r of decisions) if (r.objective_id != null) counted.add(r.objective_id)
  const cards = signOffRows(db, viewer, workspace, counted)
  const goals = goalRows(db, viewer, workspace)

  const parts: NeedsYouParts = { decisions: decisions.length, cards: cards.length, goals: goals.length }
  return { workspace, total: needsYouTotal(parts), parts, rows: { decisions, cards, goals } }
}

function splitByBot(count: NeedsYouCount, resolveSlug: (raw: string | null | undefined) => string | null): NeedsYouBotSplit {
  const split: NeedsYouBotSplit = { by_bot: {}, other: { decisions: 0, cards: 0, goals: 0 } }
  for (const part of NEEDS_YOU_PARTS) {
    for (const row of count.rows[part]) {
      const slug = resolveSlug(row.bot)
      if (slug) (split.by_bot[slug] ??= { decisions: 0, cards: 0, goals: 0 })[part] += 1
      else split.other[part] += 1
    }
  }
  return split
}

/**
 * The wire shape every surface reads (GET /api/needs-you/count, and the older
 * GET /api/decisions/queue/count which now answers with this very object).
 * `part` adds that part's rows.
 */
export function needsYouResponse(count: NeedsYouCount, agents: NeedsYouAgent[], part?: NeedsYouPart | null): NeedsYouCountResponse {
  const resolveSlug = buildAgentSlugResolver(agents)
  const split = splitByBot(count, resolveSlug)
  const by_bot: Record<string, number> = {}
  const decisions_by_bot: Record<string, number> = {}
  const blockers_by_bot: Record<string, number> = {}
  const bot_of: Record<string, string | null> = {}
  const ids: number[] = []
  let blockersOther = 0
  let blockersCount = 0
  for (const row of count.rows.decisions) {
    const slug = resolveSlug(row.bot)
    if (slug) by_bot[slug] = (by_bot[slug] ?? 0) + 1
    if (row.kind === 'decision') {
      ids.push(row.id)
      bot_of[String(row.id)] = slug
      if (slug) decisions_by_bot[slug] = (decisions_by_bot[slug] ?? 0) + 1
    } else {
      blockersCount += 1
      if (slug) blockers_by_bot[slug] = (blockers_by_bot[slug] ?? 0) + 1
      else blockersOther += 1
    }
  }
  const kindCount = (kind: NeedsYouRow['kind']) => count.rows.decisions.filter(r => r.kind === kind).length
  return {
    workspace: count.workspace,
    total: count.total,
    badge: needsYouBadgeCount(count.parts),
    parts: count.parts,
    split,
    ...(part ? { rows: count.rows[part] } : {}),
    count: count.parts.decisions,
    ids,
    by_bot,
    other: split.other.decisions,
    bot_of,
    decisions_count: ids.length,
    decisions_by_bot,
    blockers_count: blockersCount,
    blockers_by_bot,
    blockers_other: blockersOther,
    breakdown: {
      decisions: ids.length,
      access_needs: kindCount('access'),
      card_blockers: kindCount('blocked_card'),
      loop_blockers: kindCount('blocked_goal'),
    },
  }
}
