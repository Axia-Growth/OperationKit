/**
 * Progress notes and edits (obj 902217, docs/design/LOOPS.md §5.1, §8.2).
 *
 *  - `postLoopUpdate`: the owner bot or a person writes an `update`; an active
 *    helper bot writes a `helper_reply`; any other bot is refused. Empty or
 *    longer than 2,000 characters is a 400. Allowed while the loop is open or
 *    in review.
 *  - `editLoop`: the owner bot or a person changes title / goal / context. A
 *    goal change writes `goal_changed` with the old and new text (the review
 *    screen highlights it); a title or context change rides along in that
 *    event's meta when the goal changed too, and is otherwise a plain row edit.
 */
import type Database from 'better-sqlite3'
import { LOOP_UPDATE_MAX_CHARS, type LoopRow } from '../../../../shared/loops.js'
import {
  LoopError, activeHelpers, requiredText, optionalText, requireActive, requireLoop, requireOwnerOrPerson,
  TITLE_MAX, GOAL_MAX, CONTEXT_MAX, PLAIN_SUMMARY_MAX, type LoopActor,
} from './core.js'
import { appendLoopEvent } from './events.js'

type Db = Database.Database

export function postLoopUpdate(db: Db, loopId: number, opts: { actor: LoopActor; body: unknown }): { loop_id: number; event_id: number; kind: 'update' | 'helper_reply' } {
  const body = requiredText(opts.body, 'body', LOOP_UPDATE_MAX_CHARS)
  return db.transaction(() => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    let kind: 'update' | 'helper_reply' = 'update'
    const a = opts.actor
    if (a.type === 'bot' && a.slug !== loop.owner_bot) {
      if (!activeHelpers(db, loop.id).includes(a.slug)) {
        throw new LoopError('not_allowed', `${a.slug} is neither the owner nor a helper of L-${loop.id}`)
      }
      kind = 'helper_reply'
    }
    const id = appendLoopEvent(db, { loopId: loop.id, actor: a, kind, body })
    return { loop_id: loop.id, event_id: id, kind }
  })()
}

export interface EditLoopInput {
  actor: LoopActor
  title?: unknown
  goal?: unknown
  context?: unknown
  /** obj 904932: the plain-language line; "" or null clears it (the title shows instead). */
  plainSummary?: unknown
}

export function editLoop(db: Db, loopId: number, input: EditLoopInput): LoopRow {
  const title = input.title !== undefined ? requiredText(input.title, 'title', TITLE_MAX) : undefined
  const goal = input.goal !== undefined ? requiredText(input.goal, 'goal', GOAL_MAX) : undefined
  const context = input.context !== undefined ? optionalText(input.context, 'context', CONTEXT_MAX) : undefined
  const plainSummary = input.plainSummary !== undefined ? optionalText(input.plainSummary, 'plain_summary', PLAIN_SUMMARY_MAX) : undefined
  if (title === undefined && goal === undefined && context === undefined && plainSummary === undefined) throw new LoopError('invalid_input', 'Nothing to change: give title, goal, context or plain_summary')
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    requireOwnerOrPerson(loop, input.actor, 'edit the loop')
    const next = {
      title: title ?? loop.title,
      goal: goal ?? loop.goal,
      context: context === undefined ? loop.context : context,
      plainSummary: plainSummary === undefined ? loop.plain_summary ?? null : plainSummary,
    }
    db.prepare("UPDATE loops SET title = ?, goal = ?, context = ?, plain_summary = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
      .run(next.title, next.goal, next.context, next.plainSummary, loop.id)
    if (next.goal !== loop.goal) {
      const meta: Record<string, unknown> = { old_goal: loop.goal, new_goal: next.goal }
      if (next.title !== loop.title) Object.assign(meta, { old_title: loop.title, new_title: next.title })
      if (next.context !== loop.context) Object.assign(meta, { old_context: loop.context, new_context: next.context })
      appendLoopEvent(db, { loopId: loop.id, actor: input.actor, kind: 'goal_changed', body: next.goal, meta })
    }
    return requireLoop(db, loop.id)
  })()
}
