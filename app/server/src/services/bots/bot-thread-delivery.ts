/**
 * Results go back to the conversation that asked (obj 900323, gates G7/G8).
 *
 * A chat-created card today has NO path home: `agent_chat_cards` records which
 * thread filed it, and nothing ever reads that on completion. The person is
 * told "card #123 is on the board" and then hears nothing, forever, unless they
 * ask again. Obj 900309's webhook notifications cannot cover this — they JOIN
 * `objectives.agent_key_id`, which is NULL for every chat-created card, so that
 * path can never reach one. This module is the missing edge, and because it
 * keys on `bot_job_origins` (not on agent keys) the two paths are disjoint by
 * construction: no card can be delivered twice, and nothing here re-implements
 * or weakens the opt-in/dedupe contract 900309 established.
 *
 * Two steps, same shape as the webhook outbox so the dedupe reasoning is the
 * one that is already proven:
 *
 *  1. `enqueueBotThreadDeliveries` — scan new `objective_events` past a cursor,
 *     classify, `INSERT OR IGNORE` a row whose `delivery_id` is DETERMINISTIC
 *     (`bot_<kind>_<objective>`). PRIMARY KEY does the deduping, so a replayed
 *     event, a reopen→done cycle, two overlapping ticks and a restart mid-tick
 *     all collapse to ONE message. The first run anchors the cursor at the
 *     current head, so turning this on never replays history into somebody's
 *     chat.
 *  2. `deliverBotThreadMessages` — drain pending rows into
 *     `agent_chat_messages` for the ORIGINATING (user, agent) thread. Delivery
 *     is a local DB insert, so there is no network, no retry storm and no
 *     outbound surface; a failure marks the row and leaves the text alone.
 *
 * The body is assembled from FINAL values only (title, status, summary, PR
 * url). The worker's private scratch is never read — a thread message is the
 * deliverable's statement, not the worker's opinion of itself.
 */
import type { Database } from 'better-sqlite3'
import { redactLive } from '../live-redaction.js'
import { readMemoryFile } from '../live-artifacts.js'
import { notifyBotMessage } from '../agent-chat/sidebar-live.js'
import { isHighAgencyActivityCard } from '../agent-chat/high-agency-cards.js'
import { publicCardUrl } from '../../lib/public-url.js'
import { cardLinkLine, plainReviewText, pullRequestLinkLine } from '@operationkit/shared'

const CURSOR_SETTING = 'bot_thread_delivery_cursor'
const BATCH = 200

export type ThreadDeliveryKind = 'completed' | 'blocked' | 'clarification'

export interface ThreadDeliveryRow {
  delivery_id: string
  objective_id: number
  thread_user_id: number
  thread_agent_slug: string
  kind: string
  body: string
  status: string
  message_id: number | null
  last_error: string | null
  created_at: string
  delivered_at: string | null
}

/** Deterministic, and that IS the dedupe. One per (card, kind), for the card's whole life. */
export function threadDeliveryId(kind: ThreadDeliveryKind, objectiveId: number): string {
  return `bot_${kind}_${objectiveId}`
}

interface EventRow {
  id: number
  objective_id: number
  kind: string
  from_value: string | null
  to_value: string | null
  detail: string | null
  title: string
  status: string
  pr_url: string | null
  pr_number: number | null
  summary: string | null
  deleted_at: string | null
  thread_user_id: number
  thread_agent_slug: string
  owner_bot: string
}

/**
 * Which events are worth interrupting a person for.
 *
 * `completed` — the card reached a terminal `done`. `blocked` — it needs the
 * person (that is the clarification case: a worker that cannot proceed). A
 * `cancelled` card is NOT a completion and says nothing shipped; it is
 * reported as blocked so the thread still learns the job stopped.
 */
export function classifyThreadEvent(ev: { kind: string; to_value: string | null; deleted_at?: string | null }): ThreadDeliveryKind | null {
  if (ev.deleted_at) return null
  if (ev.kind === 'status' && ev.to_value === 'done') return 'completed'
  if (ev.kind === 'status' && ev.to_value === 'cancelled') return 'blocked'
  if (ev.kind === 'blocked' || ev.kind === 'needs_secret') return 'clarification'
  return null
}

/** The pull request a card's work landed in, with the state GitHub last reported. */
export interface CardResultPr {
  url: string | null
  number: number | null
  /** open | merged | closed, or null when no state is on record. */
  state: string | null
}

/** The card that carried this card's work on (a child card, or one on the same pull request or branch). */
export interface CardResultContinuation {
  id: number
  title: string
  status: string
  ai_review_verdict: string | null
  summary: string | null
}

/**
 * What a card really produced (obj 905145). `last_session_summary` alone is not
 * it: a card stopped by its time limit and then closed by sign-off has no
 * summary, yet its pull request merged and a continuation card finished the
 * work. Those four sources are the result; only when ALL are empty did the card
 * finish with nothing.
 */
export interface CardResult {
  pr: CardResultPr | null
  continuation: CardResultContinuation | null
  hasArtifact: boolean
}

const NO_RESULT: CardResult = { pr: null, continuation: null, hasArtifact: false }

function prStateRank(state: string | null): number {
  return state === 'merged' ? 0 : state === 'open' ? 1 : 2
}

/** Read the card's real result. Each source is optional; a missing table is "nothing there", never a throw. */
export function resolveCardResult(
  db: Database,
  card: { objective_id: number; pr_url?: string | null; pr_number?: number | null },
  opts: { hasArtifact?: (objectiveId: number) => boolean } = {},
): CardResult {
  const id = card.objective_id
  let pr: CardResultPr | null = null
  let prRows: { repo: string | null; pr_number: number; pr_url: string | null; state: string | null }[] = []
  try {
    prRows = db.prepare('SELECT repo, pr_number, pr_url, state FROM objective_prs WHERE objective_id = ? ORDER BY id DESC').all(id) as typeof prRows
  } catch { /* no PR table on a bare DB */ }
  const best = [...prRows].sort((x, y) => prStateRank(x.state) - prStateRank(y.state))[0]
  if (best) pr = { url: best.pr_url ?? card.pr_url ?? null, number: best.pr_number, state: best.state }
  else if ((card.pr_url ?? '').trim() || card.pr_number != null) pr = { url: card.pr_url ?? null, number: card.pr_number ?? null, state: null }

  let continuation: CardResultContinuation | null = null
  try {
    const cols = new Set((db.prepare('PRAGMA table_info(objectives)').all() as { name: string }[]).map(c => c.name))
    const links: string[] = []
    const args: unknown[] = []
    if (cols.has('parent_id')) { links.push('o.parent_id = ?'); args.push(id) }
    if (cols.has('source_job_id')) { links.push('o.source_job_id = ?'); args.push(id) }
    if (prRows.length) {
      links.push('o.id IN (SELECT p2.objective_id FROM objective_prs p2 JOIN objective_prs p1 ON p1.objective_id = ? AND p2.pr_number = p1.pr_number AND p2.repo IS p1.repo)')
      args.push(id)
    }
    if (cols.has('branch_name')) {
      links.push("(o.branch_name IS NOT NULL AND o.branch_name != '' AND o.branch_name = (SELECT s.branch_name FROM objectives s WHERE s.id = ?))")
      args.push(id)
    }
    if (links.length) {
      const verdict = cols.has('ai_review_verdict') ? 'o.ai_review_verdict' : 'NULL'
      const row = db
        .prepare(
          `SELECT o.id, o.title, o.status, ${verdict} AS ai_review_verdict, o.last_session_summary AS summary
             FROM objectives o
            WHERE o.id != ? AND o.id > ? AND o.deleted_at IS NULL AND (${links.join(' OR ')})
            ORDER BY (o.status = 'done') DESC, (${verdict} = 'pass') DESC, o.id DESC
            LIMIT 1`,
        )
        .get(id, id, ...args) as CardResultContinuation | undefined
      if (row) continuation = row
    }
  } catch { /* an older schema: no continuation on record */ }

  let hasArtifact = false
  try { hasArtifact = opts.hasArtifact ? opts.hasArtifact(id) : readMemoryFile(id, 'ARTIFACT.md').content.trim().length > 0 } catch { /* no artifact file */ }
  return { pr, continuation, hasArtifact }
}

function prResultLine(pr: CardResultPr): string {
  const name = pr.number != null ? `Pull request #${pr.number}` : 'Pull request'
  const state = pr.state === 'merged' ? 'is merged' : pr.state === 'closed' ? 'was closed without merging' : pr.state === 'open' ? 'is open' : 'was opened'
  return `${name} ${state}.`
}

function continuationLine(c: CardResultContinuation): string {
  const state = c.status === 'done' ? 'finished' : `is now ${c.status}`
  const review = c.ai_review_verdict === 'pass' ? ' and passed review' : c.ai_review_verdict === 'fail' ? ', but its review failed' : ''
  return `The work carried on in ${cardLinkLine(c.id, publicCardUrl(c.id)).replace(/^\[Open card #/, '[card #')} "${c.title}", which ${state}${review}.`
}

export function buildThreadBody(
  kind: ThreadDeliveryKind,
  row: Pick<EventRow, 'objective_id' | 'title' | 'status' | 'pr_url' | 'summary'>,
  result: CardResult = NO_RESULT,
): string {
  // obj 905144: when the card's last summary is the reviewer's raw answer, the
  // person gets a plain verdict line and the findings as a list — never the
  // <verdict>/<mode>/<findings> tags or the reviewer's notes before them. This
  // is the chat text only; the stored summary and the review gates' own parse
  // of the transcript are not touched.
  const summary = plainReviewText((row.summary ?? '').trim())
  const prUrl = result.pr?.url ?? row.pr_url
  const hasPr = result.pr != null || (row.pr_url ?? '').trim() !== ''
  // A completion with NOTHING to show must not read like a result (obj 900322's
  // truthful no-output rule). "Nothing" means nothing at all (obj 905145): no
  // result text, no pull request, no artifact and no continuation card. A card
  // closed by sign-off after a time-limit stop has no summary of its own, but
  // its merged pull request and its continuation card ARE its result.
  const hasOutput = summary !== '' || hasPr || result.continuation != null || result.hasArtifact
  const head =
    kind === 'completed'
      ? hasOutput
        ? `Your job finished — card #${row.objective_id} "${row.title}".`
        : `Card #${row.objective_id} "${row.title}" reached done but reported NO output. Nothing was produced to show you. Check the card with the link below before treating this as a result.`
      : kind === 'blocked'
        ? `Your job stopped — card #${row.objective_id} "${row.title}" is now ${row.status}.`
        : `Card #${row.objective_id} "${row.title}" needs something from you before it can go on.`
  const lines = [head]
  if (summary) lines.push('', summary.slice(0, 4000))
  if (kind === 'completed' && hasOutput) {
    const facts: string[] = []
    if (result.pr) facts.push(prResultLine(result.pr))
    if (result.continuation) facts.push(continuationLine(result.continuation))
    if (!summary && !result.pr && !result.continuation && result.hasArtifact) facts.push('It saved its result as a file on the card.')
    if (facts.length) lines.push('', facts.join(' '))
    const more = (result.continuation?.summary ?? '').trim()
    if (!summary && more) lines.push('', more.slice(0, 4000))
  }
  // obj 902872: the message ends with LINKS, never a bare URL (markdown does not
  // auto-link one, so "Open the card: https://…" was text nobody could tap). The
  // bot chat turns these lines into its "Open card #N" control
  // (shared/chat-card-links.ts); any other markdown surface shows them as links.
  const prLine = pullRequestLinkLine(prUrl)
  if (prLine) lines.push('', prLine)
  lines.push('', cardLinkLine(row.objective_id, publicCardUrl(row.objective_id)))
  // Redact LAST, over the assembled text, through the same function the live
  // artifact API already uses (services/live-redaction.ts) rather than a second
  // copy of the rules. A worker summary is untrusted text that may quote a key.
  return redactLive(lines.join('\n')).text
}

function readCursor(db: Database): number | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(CURSOR_SETTING) as { value: string } | undefined
  if (!row) return null
  const n = Number(row.value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function writeCursor(db: Database, v: number): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(CURSOR_SETTING, String(v))
}

/** Queue thread messages for new events. Returns how many rows were queued. */
export function enqueueBotThreadDeliveries(db: Database): number {
  return db.transaction((): number => {
    const head = (db.prepare('SELECT COALESCE(MAX(id), 0) AS head FROM objective_events').get() as { head: number }).head
    const cursor = readCursor(db)
    if (cursor === null) {
      writeCursor(db, head)
      return 0
    }
    if (head <= cursor) return 0

    const rows = db
      .prepare(
        `SELECT e.id, e.objective_id, e.kind, e.from_value, e.to_value, e.detail,
                o.title, o.status, o.pr_url, o.pr_number, o.last_session_summary AS summary, o.deleted_at,
                g.thread_user_id, g.thread_agent_slug, g.owner_bot
           FROM objective_events e
           JOIN bot_job_origins g ON g.objective_id = e.objective_id
           JOIN objectives o ON o.id = e.objective_id
          WHERE e.id > ? AND e.id <= ?
          ORDER BY e.id ASC
          LIMIT ?`,
      )
      .all(cursor, head, BATCH) as EventRow[]

    const insert = db.prepare(
      `INSERT OR IGNORE INTO bot_thread_deliveries (delivery_id, objective_id, thread_user_id, thread_agent_slug, kind, body)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    let queued = 0
    for (const row of rows) {
      const kind = classifyThreadEvent(row)
      if (!kind) continue
      // obj 900947 — High Agency activity (a wake, or a card a wake filed) stays
      // out of the main chat: a finish goes to the bot's Activity feed, and a
      // card that needs the person is posted by bot-attention.ts, with Approve
      // and Reply. One routing rule, one poster, no duplicate messages.
      if (isHighAgencyActivityCard(db, row.objective_id)) continue
      queued += insert.run(threadDeliveryId(kind, row.objective_id), row.objective_id, row.thread_user_id, row.thread_agent_slug, kind, buildThreadBody(kind, row, kind === 'completed' ? resolveCardResult(db, row) : NO_RESULT)).changes
    }
    writeCursor(db, rows.length ? rows[rows.length - 1].id : head)
    return queued
  })()
}

export interface DeliverResult {
  delivered: number
  failed: number
}

/**
 * Write queued messages into their originating threads. The message lands as an
 * `assistant` turn in `agent_chat_messages` for (thread_user_id, agent_slug) —
 * the SAME conversation the person is already reading, not a new one.
 */
export function deliverBotThreadMessages(db: Database, limit = 50): DeliverResult {
  const pending = db
    .prepare("SELECT * FROM bot_thread_deliveries WHERE status = 'pending' ORDER BY rowid ASC LIMIT ?")
    .all(limit) as ThreadDeliveryRow[]
  let delivered = 0
  let failed = 0
  for (const row of pending) {
    try {
      const info = db
        .prepare(
          `INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta)
           VALUES (?, ?, 'assistant', ?, ?)`,
        )
        .run(row.thread_user_id, row.thread_agent_slug, row.body, JSON.stringify({ bot_job: row.objective_id, delivery: row.delivery_id, kind: row.kind }))
      db.prepare("UPDATE bot_thread_deliveries SET status = 'delivered', message_id = ?, delivered_at = datetime('now') WHERE delivery_id = ?").run(
        Number(info.lastInsertRowid),
        row.delivery_id,
      )
      notifyBotMessage(row.thread_user_id, row.thread_agent_slug)
      delivered++
    } catch (err) {
      db.prepare("UPDATE bot_thread_deliveries SET status = 'failed', last_error = ? WHERE delivery_id = ?").run((err as Error).message, row.delivery_id)
      failed++
    }
  }
  return { delivered, failed }
}

/** One tick: scan, then drain. What a poller calls. */
export function runBotThreadDeliveryTick(db: Database): { queued: number } & DeliverResult {
  const queued = enqueueBotThreadDeliveries(db)
  return { queued, ...deliverBotThreadMessages(db) }
}
