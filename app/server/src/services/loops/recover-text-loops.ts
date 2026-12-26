/**
 * Open the loops a bot "started" as text and never got (obj 902839).
 *
 * Before PR #1169 a bot reply could carry a raw `<tool_calls>` envelope as
 * text, and it was stored verbatim in `agent_chat_messages`. When the envelope
 * named `start_loop`, the person read "started" while no loop was ever made:
 * Operator's Dec 10 ask for live, two-way voice chat with each agent was lost this
 * way. Going forward the chat loop runs such a call once (`text-tool-calls.ts`);
 * this pass recovers the ones already lost.
 *
 * Once per install (`runOnce` marker), on the first loop-sweep tick with loops
 * switched on (off = nothing read, no marker, it tries again later). For every
 * stored ASSISTANT row since `RECOVER_SINCE` whose text holds an envelope with a
 * readable `start_loop` call (title + goal), it opens that loop, owned by the bot
 * that wrote it, in the chat's workspace, with the person's preceding message as
 * the origin, and posts one update saying it was recovered and nothing is built
 * yet. It never opens one when that bot already has a loop (ANY state, so a loop
 * a person closed or dropped is not brought back) with a near-identical title, or
 * an open one about the same work (`findRelatedOpenLoop`), or when the bot may not
 * use that workspace. Only `start_loop` is recovered: a days-old decision or card
 * would be stale, and those are reported in the log instead.
 */
import type Database from 'better-sqlite3'
import { runOnce } from '../../db/table-rebuild.js'
import { readTextToolCalls, splitToolEnvelope } from '../llm-gateway/translate.js'
import { NEAR_DUPLICATE_THRESHOLD, titleSimilarity } from '../agent-chat/card-filing-guard.js'
import { formatLoopId } from '../../../../shared/loops.js'
import { loopsEnabled } from './core.js'
import { createLoop } from './create.js'
import { postLoopUpdate } from './updates.js'
import { findRelatedOpenLoop } from './related.js'

type Db = Database.Database

export const RECOVER_TEXT_LOOPS_MARKER = 'recover_text_form_start_loop_v1'
/** The window the text-form leak was seen in (the first leaked rows are from 2026-12-10). */
export const RECOVER_SINCE = '2026-12-01 00:00:00'

export interface RecoverDeps {
  /** The chat's workspace for this person and bot (engine `workspaceFor`). */
  workspaceOf: (userId: number, slug: string) => string
  /** May this bot work in that workspace (bot-workspaces `botMayUseWorkspace`). */
  botMayUse: (slug: string, workspace: string) => boolean
}

export interface RecoverResult {
  ran: boolean
  opened: Array<{ loop_id: number; title: string; owner_bot: string; message_id: number }>
  skipped: Array<{ title: string; owner_bot: string; message_id: number; why: string }>
  /** Other actions found as text that this pass does not replay (names only). */
  not_replayed: Array<{ tool: string; owner_bot: string; message_id: number }>
}

export function recoverTextFormLoopsOnce(db: Db, deps: RecoverDeps): RecoverResult {
  const out: RecoverResult = { ran: false, opened: [], skipped: [], not_replayed: [] }
  if (!loopsEnabled(db)) return out
  out.ran = runOnce(db, RECOVER_TEXT_LOOPS_MARKER, () => recover(db, deps, out))
  return out
}

function recover(db: Db, deps: RecoverDeps, out: RecoverResult): void {
  const rows = db.prepare(
    `SELECT id, user_id, agent_slug, content FROM agent_chat_messages
      WHERE role = 'assistant' AND created_at >= ? AND instr(content, 'calls>') > 0
        AND (meta IS NULL OR json_valid(meta) = 0 OR json_extract(meta, '$.outside_agent_turn') IS NULL)
      ORDER BY id LIMIT 5000`,
  ).all(RECOVER_SINCE) as Array<{ id: number; user_id: number; agent_slug: string; content: string }>
  for (const row of rows) {
    const split = splitToolEnvelope(row.content ?? '')
    if (!split) continue
    for (const call of readTextToolCalls(split.body)) {
      if (call.name !== 'start_loop') {
        out.not_replayed.push({ tool: call.name, owner_bot: row.agent_slug, message_id: row.id })
        continue
      }
      const title = typeof call.arguments.title === 'string' ? call.arguments.title.trim() : ''
      const goal = typeof call.arguments.goal === 'string' ? call.arguments.goal.trim() : ''
      const skip = (why: string) => { out.skipped.push({ title, owner_bot: row.agent_slug, message_id: row.id, why }) }
      if (!title || !goal) { skip('no title or goal'); continue }
      const named = typeof call.arguments.workspace === 'string' && call.arguments.workspace.trim() ? call.arguments.workspace.trim() : ''
      const workspace = named || deps.workspaceOf(row.user_id, row.agent_slug)
      if (!workspace || !deps.botMayUse(row.agent_slug, workspace)) { skip('bot may not use the workspace'); continue }
      const twin = (db.prepare('SELECT id, title FROM loops WHERE owner_bot = ? AND workspace = ?').all(row.agent_slug, workspace) as Array<{ id: number; title: string }>)
        .find(l => titleSimilarity(l.title, title) >= NEAR_DUPLICATE_THRESHOLD)
      if (twin) { skip(`${formatLoopId(twin.id)} already exists`); continue }
      const related = findRelatedOpenLoop(db, { ownerBot: row.agent_slug, workspace, requestText: `${title}\n${goal}` })
      if (related) { skip(`${formatLoopId(related.id)} is open for the same work`); continue }
      const asked = db.prepare(
        "SELECT id, content FROM agent_chat_messages WHERE user_id = ? AND agent_slug = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT 1",
      ).get(row.user_id, row.agent_slug, row.id) as { id: number; content: string } | undefined
      const actor = { type: 'bot' as const, slug: row.agent_slug, actsForUserId: row.user_id }
      const created = createLoop(db, {
        actor,
        workspace,
        title,
        goal,
        originKind: 'chat',
        originRef: asked ? `chat:${asked.id}` : `chat:${row.id}`,
        originExcerpt: asked?.content ?? null,
        requestedByUserId: row.user_id,
        originWhy: 'Recovered: the bot wrote start_loop as text, so this loop was never opened (obj 902839).',
      })
      postLoopUpdate(db, created.loop.id, {
        actor,
        body: 'Opened now: this loop was asked for in chat, but the bot wrote "start loop" as text instead of running it, so it was never created. Nothing has been built for it yet; the next step is to plan the work and file its first card.',
      })
      out.opened.push({ loop_id: created.loop.id, title, owner_bot: row.agent_slug, message_id: row.id })
    }
  }
}
