/**
 * The Feed page's data (obj 902316, Calm redesign 8/9): every loop the viewer
 * can see, in Operator's order (2026-12-05):
 *
 *   1. PINNED: loops that need a decision (an open decision on the loop itself
 *      or on one of its cards), newest decision first. Returned on the first
 *      page only, capped at PINNED_MAX with the full count beside it.
 *   2. PAGED: every other loop, open first, then ready for review, then closed
 *      (closed and dropped together), each group by last worked on (newest
 *      first). A pinned loop is never repeated in the paged list.
 *
 * Paging is keyset, never offset: the cursor is the (group, last worked on, id)
 * of the last row sent, so a page never re-reads what came before it and the
 * whole table is never loaded. A loop whose activity changes mid-scroll moves
 * ABOVE the cursor and is not sent again; one that changes group (open → closed)
 * can come round once more further down, which the client drops by id.
 *
 * Visibility is `loopVisibility()` (access.ts), the same rule as every other
 * loop read. Display status, card counts and the latest update come from
 * feed.ts (`loopStatuses`, `feedRow`), so the Feed agrees with every surface.
 *
 * The older `listLoopFeed` (GET /api/loops) is unchanged: bots, MCP tools and a
 * bot's Loops tab still read it.
 */
import type Database from 'better-sqlite3'
import type { LoopRow } from '../../../../shared/loops.js'
import { feedRow, loopStatuses, usernames, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT, type LoopFeedRow } from './feed.js'
import { loopVisibility, visibleCardIds, type LoopViewer } from './access.js'

type Db = Database.Database

export const PINNED_MAX = 50

/** The three groups of the paged list, in order. */
export const FEED_GROUPS = ['active', 'review', 'closed'] as const
export type FeedGroup = typeof FEED_GROUPS[number]
const GROUP_STATES: Record<FeedGroup, string[]> = {
  active: ['open'],
  review: ['review'],
  closed: ['closed', 'dropped'],
}

/** "Last worked on": the loop's last activity, else when it was started. */
const SORT_SQL = 'COALESCE(l.last_activity_at, l.created_at)'

export interface FeedCursor {
  g: number
  t: string
  id: number
}

/** Opaque cursor: [group index, last worked on, id] of the last row sent. */
export function encodeFeedPageCursor(c: FeedCursor): string {
  return Buffer.from(JSON.stringify([c.g, c.t, c.id]), 'utf8').toString('base64url')
}

export function decodeFeedPageCursor(raw: string): FeedCursor | null {
  if (typeof raw !== 'string' || raw.length > 200) return null
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (
      Array.isArray(v) && v.length === 3
      && Number.isInteger(v[0]) && v[0] >= 0 && v[0] < FEED_GROUPS.length
      && typeof v[1] === 'string' && v[1].length > 0 && v[1].length <= 40
      && Number.isSafeInteger(v[2]) && v[2] > 0
    ) return { g: v[0], t: v[1], id: v[2] }
  } catch { /* fall through */ }
  return null
}

function hasColumn(db: Db, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

/**
 * SQL for "this loop has an open decision": on the loop itself, or on any
 * card linked to it (the same rule as `openDecisionIdsForLoop`). null when the
 * decisions table is not there (nothing is ever pinned then).
 */
function openDecisionWhere(db: Db): { exists: string; newest: string } | null {
  if (!hasColumn(db, 'decisions', 'objective_id')) return null
  const onLoop = hasColumn(db, 'decisions', 'loop_id') ? 'd.loop_id = l.id OR ' : ''
  const match = `d.state = 'open' AND (${onLoop}d.objective_id IN (SELECT lc.objective_id FROM loop_cards lc WHERE lc.loop_id = l.id))`
  return {
    exists: `EXISTS (SELECT 1 FROM decisions d WHERE ${match})`,
    newest: `(SELECT MAX(d.id) FROM decisions d WHERE ${match})`,
  }
}

export interface PagedFeedFilters {
  workspace?: string
  ownerBot?: string
  requestedBy?: number
  cursor?: string | null
  limit?: number
}

export interface FeedDecisionRef {
  id: number
  question: string
  created_at: string | null
}

export interface PinnedFeedRow extends LoopFeedRow {
  /** The newest open decision this viewer may open (null = only on cards they cannot open). */
  decision: FeedDecisionRef | null
}

export interface PagedFeedRow extends LoopFeedRow {
  group: FeedGroup
}

export interface PagedFeed {
  /** First page only (no cursor); null on later pages. */
  pinned: PinnedFeedRow[] | null
  /** Every loop that needs a decision, even past PINNED_MAX. First page only. */
  pinned_total: number | null
  loops: PagedFeedRow[]
  next_cursor: string | null
  limit: number
}

function newestVisibleDecision(db: Db, v: LoopViewer, loop: LoopRow, ids: number[]): FeedDecisionRef | null {
  if (ids.length === 0) return null
  const rows = db.prepare(
    `SELECT id, objective_id, question, created_at FROM decisions WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id DESC`,
  ).all(...ids) as Array<{ id: number; objective_id: number | null; question: string | null; created_at: string | null }>
  const cardIds = rows.map(r => r.objective_id).filter((x): x is number => x != null)
  const visible = visibleCardIds(db, v, cardIds, loop.workspace)
  const d = rows.find(r => r.objective_id == null || visible.has(r.objective_id))
  return d ? { id: d.id, question: (d.question ?? '').trim() || 'A decision is waiting', created_at: d.created_at } : null
}

export function listPagedLoopFeed(db: Db, v: LoopViewer, f: PagedFeedFilters): PagedFeed {
  const limit = Math.max(1, Math.min(FEED_MAX_LIMIT, Math.floor(f.limit ?? FEED_DEFAULT_LIMIT)))
  const empty: PagedFeed = { pinned: f.cursor ? null : [], pinned_total: f.cursor ? null : 0, loops: [], next_cursor: null, limit }
  const vis = loopVisibility(v, f.workspace)
  if (!vis) return empty
  const where: string[] = [vis.sql]
  const params: unknown[] = [...vis.params]
  if (f.ownerBot) { where.push('l.owner_bot = ?'); params.push(f.ownerBot) }
  if (f.requestedBy != null) { where.push('l.requested_by_user_id = ?'); params.push(f.requestedBy) }
  const dec = openDecisionWhere(db)
  const pinnedSql = dec ? `(l.state IN ('open', 'review') AND ${dec.exists})` : '0'
  const cursor = f.cursor ? decodeFeedPageCursor(f.cursor) : null

  // ── pinned (first page only) ──
  let pinned: PinnedFeedRow[] | null = null
  let pinnedTotal: number | null = null
  if (!cursor) {
    pinned = []
    pinnedTotal = 0
    if (dec) {
      pinnedTotal = (db.prepare(`SELECT COUNT(*) AS n FROM loops l WHERE ${where.join(' AND ')} AND ${pinnedSql}`)
        .get(...params) as { n: number }).n
      const rows = db.prepare(
        `SELECT l.* FROM loops l WHERE ${where.join(' AND ')} AND ${pinnedSql}
          ORDER BY ${dec.newest} DESC, l.id DESC LIMIT ${PINNED_MAX}`,
      ).all(...params) as LoopRow[]
      const infos = loopStatuses(db, rows)
      const names = usernames(db, rows.map(r => r.requested_by_user_id))
      pinned = rows.map(l => {
        const info = infos.get(l.id)!
        return { ...feedRow(db, v, l, info, names), decision: newestVisibleDecision(db, v, l, info.open_decision_ids) }
      })
    }
  }

  // ── paged: walk the groups from the cursor's, keyset inside each ──
  const picked: Array<{ loop: LoopRow; g: number; t: string }> = []
  for (let g = cursor ? cursor.g : 0; g < FEED_GROUPS.length && picked.length <= limit; g++) {
    const states = GROUP_STATES[FEED_GROUPS[g]]
    const cw = cursor && g === cursor.g ? ` AND (${SORT_SQL} < ? OR (${SORT_SQL} = ? AND l.id < ?))` : ''
    const cp = cursor && g === cursor.g ? [cursor.t, cursor.t, cursor.id] : []
    const rows = db.prepare(
      `SELECT l.*, ${SORT_SQL} AS __t FROM loops l
        WHERE ${where.join(' AND ')} AND l.state IN (${states.map(() => '?').join(',')}) AND NOT ${pinnedSql}${cw}
        ORDER BY ${SORT_SQL} DESC, l.id DESC LIMIT ${limit + 1 - picked.length}`,
    ).all(...params, ...states, ...cp) as Array<LoopRow & { __t: string }>
    for (const r of rows) {
      const { __t, ...loop } = r
      picked.push({ loop: loop as LoopRow, g, t: __t })
    }
  }
  const page = picked.slice(0, limit)
  const last = page[page.length - 1]
  const next = picked.length > limit && last ? encodeFeedPageCursor({ g: last.g, t: last.t, id: last.loop.id }) : null
  const infos = loopStatuses(db, page.map(p => p.loop))
  const names = usernames(db, page.map(p => p.loop.requested_by_user_id))
  return {
    pinned,
    pinned_total: pinnedTotal,
    loops: page.map(p => ({ ...feedRow(db, v, p.loop, infos.get(p.loop.id)!, names), group: FEED_GROUPS[p.g] })),
    next_cursor: next,
    limit,
  }
}
