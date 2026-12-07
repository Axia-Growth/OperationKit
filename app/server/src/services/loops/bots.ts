/**
 * Helper bots and handoff (obj 902217, docs/design/LOOPS.md §3 `loop_bots`, §8.2, §10.3).
 *
 *  - The owner is `loops.owner_bot`, never a `loop_bots` row, so "exactly one
 *    owner" holds by construction.
 *  - Only the owner bot (or a person) adds or removes helpers and hands off; a
 *    helper may remove ITSELF.
 *  - A handoff makes the old owner a helper unless `keepOldOwnerAsHelper` is
 *    false; a helper that becomes the owner leaves the helper list.
 *  - A removed helper keeps its row (`removed_at`) for history.
 *
 * `checkBot` is the §10.3 hook the REST card (card 2) passes: is that bot
 * installed, enabled and allowed in the loop's workspace. It returns a refusal
 * reason or null.
 */
import type Database from 'better-sqlite3'
import type { LoopRow } from '../../../../shared/loops.js'
import {
  LoopError, actorStamp, checkBotSlug, optionalText, requireActive, requireLoop, requireOwnerOrPerson,
  NOTE_MAX, type LoopActor,
} from './core.js'
import { appendLoopEvent } from './events.js'

type Db = Database.Database
export type BotCheck = (slug: string, workspace: string) => string | null

function runCheck(check: BotCheck | undefined, slug: string, workspace: string): void {
  const why = check?.(slug, workspace)
  if (why) throw new LoopError('not_allowed', why, { bot: slug })
}

function helperRow(db: Db, loopId: number, slug: string): { removed_at: string | null } | undefined {
  return db.prepare('SELECT removed_at FROM loop_bots WHERE loop_id = ? AND bot_slug = ?').get(loopId, slug) as { removed_at: string | null } | undefined
}

/** Insert or re-activate a helper row. True when it was not an active helper before. */
function putHelper(db: Db, loopId: number, slug: string, addedBy: string): boolean {
  const row = helperRow(db, loopId, slug)
  if (row && row.removed_at == null) return false
  if (row) {
    db.prepare("UPDATE loop_bots SET removed_at = NULL, added_by = ?, added_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE loop_id = ? AND bot_slug = ?").run(addedBy, loopId, slug)
  } else {
    db.prepare('INSERT INTO loop_bots (loop_id, bot_slug, added_by) VALUES (?, ?, ?)').run(loopId, slug, addedBy)
  }
  return true
}

function dropHelper(db: Db, loopId: number, slug: string): boolean {
  return db.prepare("UPDATE loop_bots SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE loop_id = ? AND bot_slug = ? AND removed_at IS NULL").run(loopId, slug).changes > 0
}

export function addHelper(db: Db, loopId: number, slugRaw: unknown, opts: { actor: LoopActor; checkBot?: BotCheck }): { loop_id: number; added: boolean } {
  const slug = checkBotSlug(slugRaw)
  return db.transaction(() => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    requireOwnerOrPerson(loop, opts.actor, 'add helpers')
    if (slug === loop.owner_bot) throw new LoopError('invalid_input', `${slug} already owns L-${loop.id}`)
    runCheck(opts.checkBot, slug, loop.workspace)
    const added = putHelper(db, loop.id, slug, actorStamp(opts.actor))
    if (added) appendLoopEvent(db, { loopId: loop.id, actor: opts.actor, kind: 'helper_added', meta: { bot: slug } })
    return { loop_id: loop.id, added }
  })()
}

export function removeHelper(db: Db, loopId: number, slugRaw: unknown, opts: { actor: LoopActor }): { loop_id: number; removed: boolean } {
  const slug = checkBotSlug(slugRaw)
  return db.transaction(() => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    const self = opts.actor.type === 'bot' && opts.actor.slug === slug
    if (!self) requireOwnerOrPerson(loop, opts.actor, 'remove helpers')
    const removed = dropHelper(db, loop.id, slug)
    if (removed) appendLoopEvent(db, { loopId: loop.id, actor: opts.actor, kind: 'helper_removed', meta: { bot: slug, self } })
    return { loop_id: loop.id, removed }
  })()
}

export interface HandoffOptions {
  actor: LoopActor
  toBot: unknown
  note?: unknown
  keepOldOwnerAsHelper?: boolean
  checkBot?: BotCheck
}

export function handoffLoop(db: Db, loopId: number, opts: HandoffOptions): LoopRow {
  const to = checkBotSlug(opts.toBot, 'to_bot')
  const note = optionalText(opts.note, 'note', NOTE_MAX)
  return db.transaction((): LoopRow => {
    const loop = requireLoop(db, loopId)
    requireActive(loop)
    requireOwnerOrPerson(loop, opts.actor, 'hand off')
    const from = loop.owner_bot
    if (to === from) throw new LoopError('invalid_input', `${to} already owns L-${loop.id}`)
    runCheck(opts.checkBot, to, loop.workspace)
    db.prepare("UPDATE loops SET owner_bot = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(to, loop.id)
    dropHelper(db, loop.id, to)
    const keep = opts.keepOldOwnerAsHelper !== false
    if (keep) putHelper(db, loop.id, from, actorStamp(opts.actor))
    appendLoopEvent(db, { loopId: loop.id, actor: opts.actor, kind: 'handoff', body: note, meta: { from, to, old_owner_helper: keep } })
    return requireLoop(db, loop.id)
  })()
}
