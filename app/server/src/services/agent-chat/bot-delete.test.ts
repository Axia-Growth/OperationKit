// obj 902472 (F8): deleting a bot clears what it leaves behind, so a later bot
// with the same slug starts clean. Real DB, real agents dir, real delete.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-delete-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'bot-delete-test-secret-0123456789abcdef'
process.env.AGENT_FILES_DIR = path.join(TMP, 'agents')
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent } = await import('./engine.js')
const { deleteBotFolder, BOT_DELETED_REASON } = await import('./bot-delete.js')

const SLUG = 'doomed-bot'
const OTHER = 'other-bot'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const one = (sql: string, ...p: unknown[]) => getDb().prepare(sql).get(...p) as any
const count = (sql: string, ...p: unknown[]) => Number((one(sql, ...p) as { n: number }).n)

function writeBot(slug: string) {
  fs.mkdirSync(path.join(process.env.AGENT_FILES_DIR!, slug), { recursive: true })
  fs.writeFileSync(path.join(process.env.AGENT_FILES_DIR!, slug, 'agent.yaml'), `name: ${slug}\nsystem_prompt: hi\ntools: [board]\nversion: 1.0.0\nauthor: Test\n`)
}

function seed(slug: string) {
  const db = getDb()
  db.prepare(`INSERT INTO delegation_grants (granting_user_id, bot_name, agent_slug, workspace, allow_merge, expires_at, created_by)
              VALUES (1, ?, ?, 'operationkit', 1, datetime('now', '+7 days'), 'operator')`).run(`Bot ${slug}`, slug)
  const conv = db.prepare(`INSERT INTO bot_conversations (workspace, initiator_slug, recipient_slug) VALUES ('operationkit', 'someone', ?)`).run(slug)
  db.prepare(`INSERT INTO bot_messages (conversation_id, workspace, kind, from_slug, to_slug, body, status) VALUES (?, 'operationkit', 'message', 'someone', ?, 'hi', 'pending')`).run(conv.lastInsertRowid, slug)
  db.prepare(`INSERT INTO bot_messages (conversation_id, workspace, kind, from_slug, to_slug, body, status) VALUES (?, 'operationkit', 'message', 'someone', ?, 'old', 'delivered')`).run(conv.lastInsertRowid, slug)
  db.prepare(`INSERT INTO bot_full_auto (workspace, slug, enabled) VALUES ('operationkit', ?, 1)`).run(slug)
  db.prepare(`INSERT INTO agent_chat_dev_ops (slug, enabled) VALUES (?, 1)`).run(slug)
  db.prepare(`INSERT INTO agent_chat_bot_config (slug, model, all_tools) VALUES (?, 'x', 1)`).run(slug)
  db.prepare(`INSERT INTO agent_chat_card_wakes (slug, enabled) VALUES (?, 0)`).run(slug)
  db.prepare(`INSERT INTO bot_card_wakes (event_id, slug, objective_id, workspace, user_id, need_kind) VALUES (?, ?, 1, 'operationkit', 1, 'review')`).run(`ev-${slug}`, slug)
  db.prepare(`INSERT INTO bot_followups (user_id, agent_slug, workspace, note, due_at) VALUES (1, ?, 'operationkit', 'check', datetime('now', '+1 hour'))`).run(slug)
}

beforeAll(() => {
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  writeBot(SLUG)
  writeBot(OTHER)
  seed(SLUG)
  seed(OTHER)
})
afterAll(() => { try { getDb().close() } catch { /* noop */ } fs.rmSync(TMP, { recursive: true, force: true }) })

describe('deleteBotFolder clears the bot\'s grants, switches and queued work (obj 902472)', () => {
  it('revokes grants, settles queued rows, deletes settings rows; another bot is untouched', () => {
    const agent = findAgent(SLUG)
    expect(agent).toBeTruthy()
    const r = deleteBotFolder(agent!)
    expect(fs.existsSync(path.join(process.env.AGENT_FILES_DIR!, SLUG))).toBe(false)
    expect(r.cleared).toEqual({ grants_revoked: 1, bot_messages_failed: 1, card_wakes_skipped: 1, followups_dropped: 1, settings_rows_deleted: 4 })

    // Grants: revoked (kept for history) with an audit row; nothing active is left.
    expect(count(`SELECT COUNT(*) n FROM delegation_grants WHERE agent_slug = ? AND revoked_at IS NULL`, SLUG)).toBe(0)
    expect(one(`SELECT revoked_by FROM delegation_grants WHERE agent_slug = ?`, SLUG).revoked_by).toBe('system:bot-delete')
    expect(count(`SELECT COUNT(*) n FROM delegation_audit WHERE event = 'grant_revoked' AND reason = ?`, BOT_DELETED_REASON)).toBe(1)

    // Queued work: settled, never left to fire.
    expect(one(`SELECT status, last_error FROM bot_messages WHERE to_slug = ? AND body = 'hi'`, SLUG)).toEqual({ status: 'failed', last_error: BOT_DELETED_REASON })
    expect(one(`SELECT status FROM bot_messages WHERE to_slug = ? AND body = 'old'`, SLUG).status).toBe('delivered')
    expect(one(`SELECT status, skip_reason FROM bot_card_wakes WHERE slug = ?`, SLUG)).toEqual({ status: 'skipped', skip_reason: BOT_DELETED_REASON })
    expect(one(`SELECT status, end_reason FROM bot_followups WHERE agent_slug = ?`, SLUG)).toEqual({ status: 'dropped', end_reason: BOT_DELETED_REASON })

    // Settings rows: gone, so a new bot with this slug does not inherit them.
    for (const t of ['bot_full_auto', 'agent_chat_dev_ops', 'agent_chat_bot_config', 'agent_chat_card_wakes']) {
      expect(count(`SELECT COUNT(*) n FROM ${t} WHERE slug = ?`, SLUG)).toBe(0)
      expect(count(`SELECT COUNT(*) n FROM ${t} WHERE slug = ?`, OTHER)).toBe(1)
    }
    expect(count(`SELECT COUNT(*) n FROM delegation_grants WHERE agent_slug = ? AND revoked_at IS NULL`, OTHER)).toBe(1)
    expect(one(`SELECT status FROM bot_messages WHERE to_slug = ? AND body = 'hi'`, OTHER).status).toBe('pending')
    expect(one(`SELECT status FROM bot_card_wakes WHERE slug = ?`, OTHER).status).toBe('pending')
    expect(one(`SELECT status FROM bot_followups WHERE agent_slug = ?`, OTHER).status).toBe('pending')
  })
})
