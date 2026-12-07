/**
 * Rebuild one bot's derived notes from the event log (obj 902187, the
 * `rebuild_note` action of docs/design/EVENT-LOG-MEMORY.md §10). The work is in
 * derived-notes.ts; this file only gathers the inputs from the board:
 *
 *   - WHICH cards the bot owns in the workspace (`cardIdsOwnedByBot`, the one
 *     ownership rule) and their titles as labels;
 *   - the bot's display name;
 *   - the bot's folder (`findBotMemoryDir`, inside that workspace's folder of
 *     the knowledge base this install already resolves; the vault path itself
 *     is never set or changed here).
 *
 * Callers: `scripts/memory-rebuild-notes.ts` (dry run by default) and the
 * nightly pointer pass (`consolidate.ts`, card 902188), which uses
 * `botNoteInputs` for its incremental runs and this function for a full
 * rebuild. Writes only for a bot on `memory_derived_notes_bots`.
 */
import type Database from 'better-sqlite3'
import { getDb } from '../../db/index.js'
import { knowledgeBaseRoot } from '../../lib/knowledge-base-root.js'
import { noteKbChanged } from '../kb-semantic/service.js'
import { cardIdsOwnedByBot, installedChatBots, type ChatBotRef, type OwnedCard } from '../bots/card-owner.js'
import { findBotMemoryDir, safeToWrite, writeAtomic } from '../agent-chat/bot-memory.js'
import { rebuildBotNotes, type RebuildResult } from './derived-notes.js'

export interface RebuildForOptions {
  db?: Database.Database
  kbRoot?: string
  dryRun?: boolean
  now?: Date
  since?: string
  /** Installed chat bots (tests); default: the agent files on this install. */
  chatBots?: ChatBotRef[]
}

/** What a rebuild needs from the board (not from the log) for one bot in one workspace. */
export interface BotNoteInputs { slug: string; cardIds: number[]; titles: Record<number, string>; botName: string }

export function botNoteInputs(slugRaw: string, workspace: string, db: Database.Database, bots: ChatBotRef[]): BotNoteInputs {
  const slug = String(slugRaw ?? '').toLowerCase()
  const rows = db.prepare('SELECT id, owner_bot, agent_context, title FROM objectives WHERE workspace = ?').all(workspace) as Array<OwnedCard & { id: number; title: string | null }>
  const cardIds = cardIdsOwnedByBot(db, slug, rows, { chatBots: bots })
  const owned = new Set(cardIds)
  const titles: Record<number, string> = {}
  for (const r of rows) if (owned.has(r.id) && r.title) titles[r.id] = r.title
  return { slug, cardIds, titles, botName: bots.find(b => b.slug.toLowerCase() === slug)?.name ?? slug }
}

export function rebuildBotNotesFor(slugRaw: string, workspace: string, opts: RebuildForOptions = {}): RebuildResult {
  const db = opts.db ?? getDb()
  const kbRoot = opts.kbRoot ?? knowledgeBaseRoot()
  const inputs = botNoteInputs(slugRaw, workspace, db, opts.chatBots ?? installedChatBots())
  return rebuildBotNotes({
    ...inputs,
    workspace,
    dir: findBotMemoryDir(inputs.slug, kbRoot, workspace),
    kbRoot,
    db,
    now: opts.now,
    since: opts.since,
    dryRun: opts.dryRun,
    safeToWrite,
    writeAtomic,
    noteChanged: noteKbChanged,
  })
}
