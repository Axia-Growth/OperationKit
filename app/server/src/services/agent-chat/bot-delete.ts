// ── Deleting a bot from the Bots sidebar (obj 900798) ──
//
// A bot IS its agent folder (<agents dir>/<slug>/agent.{yaml,md}). "Delete"
// takes that folder out of the agents dir so the bot leaves every person's
// list — but it MOVES the folder into <agents dir>/.deleted/<slug>-<stamp>/
// instead of erasing it. `.deleted` can never be listed as a bot (a leading dot
// fails the slug rule), and an admin can bring the bot back by moving the
// folder back. People's own chat history with the bot is not touched.
//
// What cannot be deleted this way, on purpose:
//   - a BUILT-IN bot ships inside the app (read-only); hide it instead, or
//     switch all built-ins off with AGENT_CHAT_BUILTINS=0.
//   - the DEMO bot is the demo setting; turn the demo off instead.
// The route that calls this is admin + signed-in-browser only (the same gate
// as changing a bot's model or tools).
import { forgetBotSecretGrants } from './bot-secret-access.js'
import fs from 'fs'
import type Database from 'better-sqlite3'
import path from 'path'
import { getDb } from '../../db/index.js'
import { agentsDir, type ChatAgent } from './agent-defs.js'
import { forgetBotEverywhere } from './sidebar.js'
import { forgetBotWorkspaceAccess } from './bot-workspaces.js'
import { forgetFullAccess } from './bot-full-access.js'

export class BotDeleteRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface BotDeleteResult {
  slug: string
  /** Where the agent folder went (inside the agents dir), so it can be restored by hand. */
  moved_to: string
  /** High Agency wakes switched off for the deleted bot. */
  high_agency_disabled: boolean
  /** obj 902472: what else was cleared so a future bot with the same slug starts clean. */
  cleared: BotRowsCleared
}

export interface BotRowsCleared {
  grants_revoked: number
  bot_messages_failed: number
  card_wakes_skipped: number
  followups_dropped: number
  settings_rows_deleted: number
}

/** Reason stamped on every row the delete settles, so the history says why. */
export const BOT_DELETED_REASON = 'bot_deleted'

/**
 * obj 902472 (F8): clear the rows a deleted bot leaves behind. Without this a
 * later bot created with the same slug inherited the old bot's merge/deploy
 * grants, Full Auto, Dev-ops switch, model/tool override and card-wake switch,
 * and queued messages, card wakes and follow-ups for it would still fire.
 *
 * History is kept: grants are REVOKED (plus a `grant_revoked` audit row), queued
 * work is settled as failed / skipped / dropped with reason `bot_deleted`. Only
 * the per-bot SETTINGS rows are deleted. Each table is guarded on its own so a
 * missing table (an older DB) never stops the rest.
 */
export function clearDeletedBotRows(db: Database.Database, slug: string, actor = 'system:bot-delete'): BotRowsCleared {
  const out: BotRowsCleared = { grants_revoked: 0, bot_messages_failed: 0, card_wakes_skipped: 0, followups_dropped: 0, settings_rows_deleted: 0 }
  const step = (what: string, fn: () => void) => {
    try { fn() } catch (err) {
      console.warn(`[agent-chat] bot delete: could not clear ${what} for ${slug}:`, err instanceof Error ? err.message : err)
    }
  }
  step('delegation grants', () => {
    const live = db
      .prepare("SELECT id, workspace, bot_name FROM delegation_grants WHERE LOWER(TRIM(COALESCE(agent_slug, ''))) = LOWER(TRIM(?)) AND revoked_at IS NULL")
      .all(slug) as { id: number; workspace: string; bot_name: string }[]
    const revoke = db.prepare("UPDATE delegation_grants SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
    const audit = db.prepare("INSERT INTO delegation_audit (event, grant_id, workspace, bot_name, actor, reason) VALUES ('grant_revoked', ?, ?, ?, ?, ?)")
    db.transaction(() => {
      for (const g of live) {
        out.grants_revoked += revoke.run(actor, g.id).changes
        audit.run(g.id, g.workspace, g.bot_name, actor, BOT_DELETED_REASON)
      }
    })()
  })
  step('queued bot messages', () => {
    out.bot_messages_failed = db
      .prepare("UPDATE bot_messages SET status = 'failed', last_error = ?, lease_until = NULL, next_attempt_at = NULL WHERE to_slug = ? COLLATE NOCASE AND status IN ('pending', 'delivering')")
      .run(BOT_DELETED_REASON, slug).changes
  })
  step('card wakes', () => {
    out.card_wakes_skipped = db
      .prepare("UPDATE bot_card_wakes SET status = 'skipped', skip_reason = ?, lease_until = NULL, finished_at = datetime('now') WHERE slug = ? COLLATE NOCASE AND status IN ('pending', 'running')")
      .run(BOT_DELETED_REASON, slug).changes
  })
  step('follow-ups', () => {
    out.followups_dropped = db
      .prepare("UPDATE bot_followups SET status = 'dropped', end_reason = ?, lease_until = NULL, finished_at = datetime('now') WHERE agent_slug = ? COLLATE NOCASE AND status IN ('pending', 'running')")
      .run(BOT_DELETED_REASON, slug).changes
  })
  for (const table of ['bot_full_auto', 'agent_chat_dev_ops', 'agent_chat_bot_config', 'agent_chat_card_wakes']) {
    step(table, () => {
      out.settings_rows_deleted += db.prepare(`DELETE FROM ${table} WHERE slug = ? COLLATE NOCASE`).run(slug).changes
    })
  }
  return out
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function deleteBotFolder(agent: ChatAgent, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}): BotDeleteResult {
  if (agent.source === 'builtin') {
    throw new BotDeleteRefused(409, `${agent.name} ships with the app and can't be deleted. Hide it from your sidebar instead.`)
  }
  if (agent.source === 'demo') {
    throw new BotDeleteRefused(409, 'The demo bot is switched by the demo setting. Turn the demo off instead.')
  }
  const root = path.resolve(agentsDir(opts.env))
  const dir = path.resolve(root, agent.slug)
  // The slug came from a folder name that already passed the slug rule; this is
  // belt and braces so a path can never point outside the agents dir.
  if (path.dirname(dir) !== root || !path.basename(dir) || path.basename(dir).startsWith('.')) {
    throw new BotDeleteRefused(400, 'That bot id is not a folder in the agents dir.')
  }
  let real: string
  try {
    real = fs.realpathSync(dir)
  } catch {
    throw new BotDeleteRefused(404, `No agent folder for "${agent.slug}" on this server.`)
  }
  const realRoot = fs.realpathSync(root)
  if (path.dirname(real) !== realRoot) throw new BotDeleteRefused(400, 'That bot folder is outside the agents dir.')

  const trash = path.join(root, '.deleted')
  fs.mkdirSync(trash, { recursive: true })
  let target = path.join(trash, `${agent.slug}-${stamp(opts.now ?? new Date())}`)
  for (let i = 2; fs.existsSync(target); i++) target = `${target.replace(/-\d+$/, '')}-${i}`
  fs.renameSync(dir, target)

  // A deleted bot must not keep waking on a schedule. The routine row is kept
  // (switched off, never deleted) the same way the boot resync treats a bot
  // whose file was removed by hand.
  const db = getDb()
  let haDisabled = false
  try {
    const ha = db.prepare('SELECT enabled, routine_id FROM agent_chat_high_agency WHERE slug = ?').get(agent.slug) as
      | { enabled: number; routine_id: number | null }
      | undefined
    if (ha) {
      haDisabled = Number(ha.enabled) === 1
      db.prepare("UPDATE agent_chat_high_agency SET enabled = 0, updated_at = datetime('now') WHERE slug = ?").run(agent.slug)
      if (ha.routine_id != null) db.prepare('UPDATE routines SET enabled = 0 WHERE id = ?').run(ha.routine_id)
    }
  } catch (err) {
    console.warn('[agent-chat] could not switch off High Agency for a deleted bot:', err instanceof Error ? err.message : err)
  }
  forgetBotEverywhere(agent.slug)
  // Its workspace access goes too (obj 900797): restored or re-created, it starts with none.
  forgetBotWorkspaceAccess(agent.slug)
  // …and its Full access (obj 900972). The audit log is kept.
  forgetFullAccess(agent.slug)
  // …and its per-bot secret grants (obj 901484). The secrets audit log is kept.
  forgetBotSecretGrants(agent.slug)
  // …and its grants, switches and queued work (obj 902472).
  const cleared = clearDeletedBotRows(db, agent.slug)
  return { slug: agent.slug, moved_to: path.relative(root, target), high_agency_disabled: haDisabled, cleared }
}
