/**
 * Multiplayer agents, phase 1 (obj 903016) — review of PR 1210 (card #903025).
 *
 * Deleting a user must work exactly as it did before the agent ownership tables
 * existed, flag on or off: `agent_chat_bot_meta.owner_user_id` references
 * users(id) with no delete rule and the boot seed fills it whatever the flag
 * says, so before the fix `DELETE /api/admin/users/:id` failed with a foreign key
 * error for any agent owner and the Cloudflare Access revoke never ran.
 *
 * Through the real route: delete the owner of a Private agent, the first admin
 * who owns a Team agent, and a member; each with the flag off and on. The delete
 * succeeds, the revoke step is reached, ownership follows the trigger's rule,
 * the audit history stays, and a second boot seed writes nothing.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'

// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const revoked: Array<string | null> = []
vi.mock('../services/cf-access-user-sync.js', async importOriginal => {
  const real = await importOriginal<typeof import('../services/cf-access-user-sync.js')>()
  return {
    ...real,
    syncUserAccessEmail: async (before: string | null, after: string | null) => {
      if (after === null) revoked.push(before)
      return { ok: true }
    },
  }
})

const TMP_DB = path.join(os.tmpdir(), `cc-admin-users-agent-owner-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-admin-users-agent-owner-xx'

const { initDb, getDb } = await import('../db/index.js')
const { default: adminUsersRouter } = await import('./admin-users.js')
const { generateToken } = await import('../middleware/auth.js')
const { seedAgentOwnershipOnce, AGENT_OWNERSHIP_SEED_MARKER } = await import('../db/agent-ownership-seed.js')
const { agentLevel } = await import('../services/agent-chat/agent-access.js')

let server: http.Server
let baseUrl: string
let cookie: string
let nextId = 100

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  // The caller: an admin who owns nothing here (id 1 = the first admin).
  getDb().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'caller', 'x', 'admin')").run()
  const caller = getDb().prepare('SELECT * FROM users WHERE id = 1').get() as never
  cookie = `token=${generateToken(caller)}`
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin/users', adminUsersRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch {}
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(`${TMP_DB}${s}`)) fs.unlinkSync(`${TMP_DB}${s}`)
})

beforeEach(() => { revoked.length = 0 })

function setFlag(on: boolean) {
  const db = getDb()
  db.prepare("DELETE FROM settings WHERE key = 'multiplayer_agents_enabled'").run()
  if (on) db.prepare("INSERT INTO settings (key, value) VALUES ('multiplayer_agents_enabled', '1')").run()
}

function user(role: 'admin' | 'member', tag: string): number {
  const id = nextId++
  getDb().prepare('INSERT INTO users (id, username, password_hash, role, email) VALUES (?, ?, ?, ?, ?)')
    .run(id, `${tag}-${id}`, 'x', role, `${tag}-${id}@example.test`)
  return id
}

function say(userId: number, slug: string, n = 1) {
  const st = getDb().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, ?, 'user', 'hi')")
  for (let i = 0; i < n; i++) st.run(userId, slug)
}

/** Run the boot seed again over the current chat history (new slugs only get rows). */
function reseed() {
  getDb().prepare('DELETE FROM schema_migrations WHERE name = ?').run(AGENT_OWNERSHIP_SEED_MARKER)
  seedAgentOwnershipOnce(getDb())
}

function meta(slug: string) {
  return getDb().prepare('SELECT visibility, owner_user_id, identity_user_id FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as
    { visibility: string; owner_user_id: number; identity_user_id: number | null } | undefined
}
function members(slug: string) {
  return (getDb().prepare('SELECT user_id FROM agent_chat_bot_members WHERE slug = ? ORDER BY user_id').all(slug) as Array<{ user_id: number }>).map(r => r.user_id)
}
function auditCount(slug: string) {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM agent_audit_log WHERE agent_slug = ?').get(slug) as { n: number }).n
}
function transfers(slug: string) {
  return (getDb().prepare("SELECT detail FROM agent_audit_log WHERE agent_slug = ? AND event = 'owner_transferred' ORDER BY id").all(slug) as Array<{ detail: string }>)
    .map(r => JSON.parse(r.detail))
}
function del(id: number) {
  return fetch(`${baseUrl}/api/admin/users/${id}`, { method: 'DELETE', headers: { cookie } })
}

/** A second boot pass writes nothing: no new meta, member or audit rows. */
function expectSecondSeedQuiet() {
  const db = getDb()
  const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
  const before = ['agent_chat_bot_meta', 'agent_chat_bot_members', 'agent_audit_log'].map(count)
  seedAgentOwnershipOnce(db)
  expect(['agent_chat_bot_meta', 'agent_chat_bot_members', 'agent_audit_log'].map(count)).toEqual(before)
}

describe.each([false, true])('user delete with multiplayer_agents_enabled=%s', flagOn => {
  beforeEach(() => setFlag(flagOn))

  it('deletes the owner of a Private agent; ownership passes to the first remaining admin', async () => {
    const owner = user('member', 'solo-owner')
    const slug = `solo-${owner}`
    say(owner, slug, 2)
    reseed()
    expect(meta(slug)).toMatchObject({ visibility: 'private', owner_user_id: owner })
    const history = auditCount(slug)

    const res = await del(owner)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(revoked).toEqual([`solo-owner-${owner}@example.test`])
    expect(getDb().prepare('SELECT 1 FROM users WHERE id = ?').get(owner)).toBeUndefined()
    expect(meta(slug)).toMatchObject({ visibility: 'private', owner_user_id: 1 })
    // History stays, plus ONE row naming the owner change (review of PR 1211).
    expect(auditCount(slug)).toBe(history + 1)
    expect(transfers(slug)).toEqual([{ from: owner, to: 1, reason: 'user_deleted' }])
    expectSecondSeedQuiet()
  })

  it('deletes the first admin who owns a Team agent; the next admin takes it and leaves the member list', async () => {
    const db = getDb()
    const firstAdmin = user('admin', 'first-admin')
    const nextAdmin = user('admin', 'next-admin')
    const member = user('member', 'teammate')
    const slug = `team-${firstAdmin}`
    say(member, slug, 3)
    say(nextAdmin, slug, 1)
    // Team agent owned by firstAdmin, nextAdmin and member as members.
    db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES (?, 'team', ?)").run(slug, firstAdmin)
    for (const id of [nextAdmin, member]) db.prepare("INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, 'member')").run(slug, id)
    db.prepare("INSERT INTO agent_audit_log (agent_slug, actor_user_id, actor_kind, event) VALUES (?, ?, 'person', 'member_added')").run(slug, firstAdmin)
    // Demote every other admin so nextAdmin is the first REMAINING admin. The
    // caller stays an admin for the route: its role is carried in its JWT.
    const others = (db.prepare("SELECT id FROM users WHERE role = 'admin' AND id NOT IN (?, ?)").all(firstAdmin, nextAdmin) as Array<{ id: number }>).map(r => r.id)
    for (const id of others) db.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(id)
    try {
      const res = await del(firstAdmin)
      expect(res.status).toBe(200)
      expect(revoked).toEqual([`first-admin-${firstAdmin}@example.test`])
    } finally {
      for (const id of others) db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(id)
    }
    expect(meta(slug)).toMatchObject({ visibility: 'team', owner_user_id: nextAdmin })
    expect(members(slug)).toEqual([member]) // the owner is never a member row
    expect(transfers(slug)).toEqual([{ from: firstAdmin, to: nextAdmin, reason: 'user_deleted' }])
    // History stays, and still names the deleted person.
    expect(db.prepare('SELECT actor_user_id FROM agent_audit_log WHERE agent_slug = ? AND event = ?').get(slug, 'member_added')).toEqual({ actor_user_id: firstAdmin })
    if (flagOn) expect(agentLevel(slug, nextAdmin)).toBe('owner')
    expect(db.pragma('foreign_key_check')).toEqual([])
    expectSecondSeedQuiet()
  })

  it('deletes a member of a Team agent; their member row goes, the agent is untouched', async () => {
    const a = user('member', 'chatter-a')
    const b = user('member', 'chatter-b')
    const slug = `shared-${a}`
    say(a, slug, 2)
    say(b, slug, 1)
    reseed()
    expect(meta(slug)).toMatchObject({ visibility: 'team', owner_user_id: 1 })
    expect(members(slug)).toEqual([a, b])

    const res = await del(b)
    expect(res.status).toBe(200)
    expect(revoked).toEqual([`chatter-b-${b}@example.test`])
    expect(meta(slug)).toMatchObject({ visibility: 'team', owner_user_id: 1 })
    expect(members(slug)).toEqual([a])
    const removed = getDb().prepare("SELECT detail FROM agent_audit_log WHERE agent_slug = ? AND event = 'member_removed'").all(slug) as Array<{ detail: string }>
    expect(removed.map(r => JSON.parse(r.detail))).toEqual([{ user_id: b, reason: 'user_deleted' }])
    expectSecondSeedQuiet()
  })

  it('with no admin left, the agent row and its members go (re-created lazily); an identity pointing at the user is cleared', async () => {
    const db = getDb()
    const owner = user('member', 'last-owner')
    const other = user('member', 'other')
    const identity = user('member', 'identity')
    const slug = `orphan-${owner}`
    const keep = `kept-${owner}`
    db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES (?, 'team', ?)").run(slug, owner)
    db.prepare("INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, 'viewer')").run(slug, other)
    db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id, identity_user_id) VALUES (?, 'private', ?, ?)").run(keep, other, identity)
    const adminIds = (db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as Array<{ id: number }>).map(r => r.id)
    db.prepare("UPDATE users SET role = 'member' WHERE role = 'admin'").run()
    try {
      db.prepare('DELETE FROM users WHERE id = ?').run(owner) // no admin left to take it
      db.prepare('DELETE FROM users WHERE id = ?').run(identity)
    } finally {
      for (const id of adminIds) db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(id)
    }
    expect(meta(slug)).toBeUndefined()
    expect(members(slug)).toEqual([])
    expect(transfers(slug)).toEqual([{ from: owner, to: null, reason: 'user_deleted' }])
    expect(meta(keep)).toMatchObject({ owner_user_id: other, identity_user_id: null })
    expect(db.pragma('foreign_key_check')).toEqual([])
  })
})
