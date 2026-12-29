// ── What the person is shown for a bot's own follow-up (obj 904928) ──
//
// A follow-up's note is the bot's instruction to itself. Two chat rows carry it:
//   - the `schedule_followup` tool line  "Follow-up scheduled for 10:03: <note>"
//   - the `followup_wake` trigger line    "Follow-up #89 fired early (card #N changed): <note>"
//
// Both rows stay stored in full, untouched: the model reads its earlier tool
// lines back from them in later turns (engine.ts history), and they are the
// lane's own record next to `bot_followups.note` and the activity log.
//
// This file is the one place that turns them into what a person reads: a short
// plain status line with no note text. Every route that sends chat rows to a
// client passes them through `chatRowsForDisplay`, so the web app, the mobile
// app and the team feed all get the same thing, including for rows stored
// before this change.
import { getDb } from '../../db/index.js'
import { followupFiredStatus, followupScheduledStatus } from '../../../../shared/followup-display.js'
import type { ChatFollowup } from '@operationkit/shared'
import { FOLLOWUP_WAKE_TOOL_NAME, isoTime, serverClock, type FollowupInfo } from './followups.js'

/** The parts of a chat row this needs. Both ChatMessageRow and a raw table row fit. */
export interface DisplayRow {
  role: string
  content: string
  tool_name: string | null
  meta?: { kind?: string; ok?: boolean; followup_id?: number; objective_id?: number } | null
}

type FollowupFacts = { id: number; card_id: number | null; due_at: string }

function followupFacts(ids: number[]): Map<number, FollowupFacts> {
  const clean = [...new Set(ids.filter(n => Number.isInteger(n) && n > 0))]
  if (clean.length === 0) return new Map()
  try {
    const rows = getDb()
      .prepare(`SELECT id, card_id, due_at FROM bot_followups WHERE id IN (${clean.map(() => '?').join(', ')})`)
      .all(...clean) as FollowupFacts[]
    return new Map(rows.map(r => [r.id, r]))
  } catch {
    // The table is absent on an install that never ran the migration: the generic line still hides the note.
    return new Map()
  }
}

/** Which follow-up line a row is, if any. */
function followupLineKind(r: DisplayRow): 'fired' | 'scheduled' | null {
  if (r.role !== 'tool' || typeof r.meta?.followup_id !== 'number') return null
  if (r.tool_name === FOLLOWUP_WAKE_TOOL_NAME && r.meta.kind === 'followup_fired') return 'fired'
  if (r.tool_name === 'schedule_followup' && r.meta.ok !== false) return 'scheduled'
  return null
}

function clockOf(dueAt: string | undefined): string | null {
  const iso = dueAt ? isoTime(dueAt) : null
  return iso ? serverClock(new Date(iso)) : null
}

/**
 * The same rows, with each follow-up line's text replaced by its short status.
 * A fired line also gets the card's id in `meta.objective_id`, so the client can
 * link it. Nothing is written: the stored rows keep the full text.
 */
export function chatRowsForDisplay<T extends DisplayRow>(rows: T[]): T[] {
  const lines = rows.filter(r => followupLineKind(r))
  if (lines.length === 0) return rows
  const facts = followupFacts(lines.map(r => r.meta?.followup_id as number))
  return rows.map(r => {
    const kind = followupLineKind(r)
    if (!kind) return r
    const f = facts.get(r.meta?.followup_id as number)
    if (kind === 'scheduled') return { ...r, content: followupScheduledStatus(clockOf(f?.due_at)) }
    const cardId = f?.card_id ?? null
    return { ...r, content: followupFiredStatus(cardId), meta: { ...r.meta, ...(cardId ? { objective_id: cardId } : {}) } }
  })
}

/** A follow-up's live state for the conversation (when it fires, its card, Cancel): everything but the note. */
export function followupForChat(f: FollowupInfo): ChatFollowup {
  const out: ChatFollowup = { ...f }
  delete out.note
  return out
}
