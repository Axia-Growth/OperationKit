/**
 * Loop timeline → the event log (obj 902220, card 10 of docs/design/LOOPS.md §13).
 *
 *   loop_events → loop.<kind>   (one event per timeline row; cursor = loop_events.id)
 *
 * `loop_events` is append-only (schema triggers + `loop-events.guard.test.ts`),
 * so an id cursor reads every row exactly once and a backfill is the same code
 * run from cursor 0. The loops service is unchanged: this tails the table.
 *
 * The target file is the LOOP's workspace (`loops.workspace`, server data), never
 * anything in the row's text. A card named by an event is kept as `card_id` only
 * while that card still lives in the loop's workspace; a card that has since moved
 * elsewhere is dropped from `card_id` (`meta.card_elsewhere`) so a workspace file
 * never points at another workspace's card.
 *
 * Who wrote it comes from the row's `actor_type` / `actor` (written by
 * `services/loops/events.ts` from the server-derived `LoopActor`):
 *   person → `user:<id>`, bot → `bot:<slug>`, system → `system:<job>`.
 */
import { loopMemoryKind, type MemoryActorType, type MemoryEventInput } from '../../../../../shared/memory-log.js'
import { isoFromDb, parseJson, wsFile, type IngestContext } from './core.js'
import type { MapResult, Row, TableIngester } from './driver.js'

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

/** Plain words per loop kind, for the event title (memory search reads titles). */
const KIND_WORDS: Record<string, string> = {
  created: 'loop opened',
  update: 'progress update',
  card_linked: 'card linked',
  card_unlinked: 'card unlinked',
  card_status: 'card moved',
  decision_raised: 'decision raised',
  decision_answered: 'decision answered',
  helper_added: 'helper bot added',
  helper_removed: 'helper bot removed',
  helper_reply: 'helper bot replied',
  handoff: 'handed off',
  goal_changed: 'goal changed',
  marked_complete: 'marked complete',
  sent_back: 'sent back',
  closed: 'closed',
  dropped: 'dropped',
  reopened: 'reopened',
  stuck: 'stuck',
  unstuck: 'no longer stuck',
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function who(row: Row): { actor_type: MemoryActorType; actor: string } | null {
  const type = str(row.actor_type)
  const actor = str(row.actor)
  if (!actor) return null
  if (type === 'person') {
    const id = num(actor)
    return id ? { actor_type: 'person', actor: `user:${id}` } : null
  }
  if (type === 'bot') return SLUG_RE.test(actor) ? { actor_type: 'bot', actor: `bot:${actor}` } : null
  if (type === 'system') return { actor_type: 'system', actor: `system:${actor.slice(0, 80)}` }
  return null
}

/** One loop_events row (joined with its loop) → one `loop.*` event in the loop's workspace file. */
export function mapLoopEvent(row: Row, ctx: IngestContext): MapResult {
  const eventId = num(row.id)
  const loopId = num(row.loop_id)
  if (!eventId || !loopId) return { skip: 'no_loop' }
  const kind = loopMemoryKind(row.kind)
  if (!kind) return { skip: 'unknown_kind' }
  const ws = ctx.knownWorkspace(row.l_workspace)
  if (!ws) return { skip: 'no_workspace' }
  const at = isoFromDb(str(row.at))
  if (!at) return { skip: 'bad_time' }
  const actor = who(row)
  if (!actor) return { skip: 'no_actor' }

  const linkedCard = num(row.objective_id)
  const cardHere = linkedCard !== null && ctx.cardWorkspace(linkedCard) === ws
  const loopKind = String(row.kind)
  const loopTitle = (str(row.l_title) ?? '').slice(0, 160)
  const words = KIND_WORDS[loopKind] ?? loopKind
  const cardPart = cardHere ? ` (card #${linkedCard})` : ''

  const event: MemoryEventInput = {
    uid: `loop_events:${eventId}`,
    occurred_at: at,
    kind,
    actor_type: actor.actor_type,
    actor: actor.actor,
    card_id: cardHere ? linkedCard : null,
    decision_id: num(row.decision_id),
    title: `Loop L-${loopId} ${loopTitle ? `"${loopTitle}" ` : ''}${words}${cardPart}`,
    body: str(row.body) ?? '',
    raw_ref: `table:loop_events#${eventId}`,
    meta: {
      source: 'loop_events',
      workspace: ws,
      loop_id: loopId,
      loop_kind: loopKind,
      owner_bot: str(row.l_owner_bot),
      pr_url: str(row.pr_url),
      ...(linkedCard !== null && !cardHere ? { card_elsewhere: true } : {}),
      ...(str(row.meta) ? { loop_meta: parseJson(row.meta) } : {}),
    },
  }
  return [{ file: wsFile(ws), event }]
}

export const loopEventsIngester: TableIngester = {
  source: 'loop_events',
  tables: ['loop_events', 'loops'],
  read: (db, cursor, limit) => db.prepare(
    `SELECT e.*, l.workspace AS l_workspace, l.title AS l_title, l.owner_bot AS l_owner_bot
       FROM loop_events e LEFT JOIN loops l ON l.id = e.loop_id
      WHERE e.id > ? ORDER BY e.id LIMIT ?`,
  ).all(Number(cursor) || 0, limit) as Row[],
  cursorOf: row => String(row.id),
  map: mapLoopEvent,
}

export const LOOP_INGESTERS: TableIngester[] = [loopEventsIngester]
