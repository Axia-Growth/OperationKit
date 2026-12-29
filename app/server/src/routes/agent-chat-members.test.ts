/**
 * Multiplayer agents phase 2 (obj 903028): the per-agent ACL on the existing chat
 * routes plus the members / visibility / owner routes, over real HTTP.
 *
 *   - switch off: every route answers exactly as before (everyone sees every agent);
 *   - switch on: a stranger gets the SAME 404 as a missing agent, on the agent,
 *     its messages, its threads and its settings, and it is not in GET /agents;
 *   - an install admin may administer someone's Private agent but never read its chat;
 *   - a viewer can read but not send; members CRUD follows the manager rules;
 *   - writes need a browser person and the switch on, and are audited.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-members-routes'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-members-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59947'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-members-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { createChatSecretRequest } = await import('../services/agent-chat/chat-secret-requests.js')

const ADMIN = 1
const OWNER = 2
const VIEWER = 3
const MEMBER = 4
const MANAGER = 5
const STRANGER = 6
const OUTSIDER = 7 // in another workspace only

type Loose = any

let server: http.Server
let baseUrl: string

function tokenFor(id: number) {
  const role = id === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(as: number, method: string, p: string, body?: unknown, opts: { bearer?: boolean; key?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.key) headers.Authorization = `Bearer ${opts.key}`
  else if (opts.bearer) headers.Authorization = `Bearer ${tokenFor(as)}`
  else headers.Cookie = `token=${tokenFor(as)}`
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}

function setFlag(v: string | null) {
  const db = getDb()
  db.prepare("DELETE FROM settings WHERE key = 'multiplayer_agents_enabled'").run()
  if (v !== null) db.prepare("INSERT INTO settings (key, value) VALUES ('multiplayer_agents_enabled', ?)").run(v)
}

function resetSharing() {
  const db = getDb()
  db.prepare('DELETE FROM agent_audit_log').run()
  db.prepare('DELETE FROM agent_chat_bot_members').run()
  db.prepare('DELETE FROM agent_chat_bot_meta').run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('crew', ?, ?)`)
  add.run(VIEWER, 'viewer'); add.run(MEMBER, 'member'); add.run(MANAGER, 'manager')
}

const audit = (slug: string) => (getDb().prepare('SELECT event FROM agent_audit_log WHERE agent_slug = ? ORDER BY id').all(slug) as Array<{ event: string }>).map(r => r.event)

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, VIEWER, MEMBER, MANAGER, STRANGER, OUTSIDER]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `u${id}`, id === ADMIN ? 'admin' : 'member')
  }
  for (const ws of ['ops', 'other']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  for (const id of [OWNER, VIEWER, MEMBER, MANAGER, STRANGER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ops', 'member', 'all')`).run(id)
  }
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'other', 'member', 'all')`).run(OUTSIDER)
  for (const slug of ['mine', 'crew']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives]\n`)
    grantBotWorkspace(slug, 'ops', 'test')
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => { setFlag(null); resetSharing() })

const slugs = (json: Loose) => (json.agents as Loose[]).map(a => a.slug).sort()

describe('switch off: nothing changes', () => {
  it('everyone lists and opens every agent, and the list has no access field', async () => {
    for (const who of [STRANGER, OUTSIDER, ADMIN]) {
      const list = await call(who, 'GET', '/agents')
      expect(list.status).toBe(200)
      expect(slugs(list.json)).toEqual(['crew', 'mine'])
      expect(list.json.agents[0].access).toBeUndefined()
      expect((await call(who, 'GET', '/agents/mine')).status).toBe(200)
      expect((await call(who, 'GET', '/agents/mine/messages')).status).toBe(200)
    }
  })
  it('GET members answers the missing-agent 404 and seeds no meta row (card #903031 F3)', async () => {
    getDb().prepare("DELETE FROM agent_chat_bot_meta WHERE slug = 'mine'").run()
    const missing = await call(OWNER, 'GET', '/agents/nope')
    const r = await call(OWNER, 'GET', '/agents/mine/members')
    expect(r.status).toBe(404)
    expect(r.json.error).toBe(missing.json.error.replace('nope', 'mine'))
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agent_chat_bot_meta WHERE slug = 'mine'").get()).toEqual({ n: 0 })
  })
  it('member writes are refused and nothing is written', async () => {
    const r = await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'member' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('multiplayer_disabled')
    expect(audit('crew')).toEqual([])
  })
})

describe('switch on: the ACL', () => {
  beforeEach(() => setFlag('1'))

  it("a deleted owner's Private agent passes to the first admin, audited, and the admin never sees that person's chat", async () => {
    const db = getDb()
    const LEAVER = 80
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'leaver', 'x', 'member')`).run(LEAVER)
    db.prepare(`UPDATE agent_chat_bot_meta SET owner_user_id = ? WHERE slug = 'mine'`).run(LEAVER)
    db.prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'mine', 'user', 'leaver secret plan')`).run(LEAVER)
    db.prepare('DELETE FROM users WHERE id = ?').run(LEAVER)
    const row = db.prepare(`SELECT detail FROM agent_audit_log WHERE agent_slug = 'mine' AND event = 'owner_transferred'`).get() as { detail: string }
    expect(JSON.parse(row.detail)).toEqual({ from: LEAVER, to: ADMIN, reason: 'user_deleted' })
    const r = await call(ADMIN, 'GET', '/agents/mine/messages')
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.json)).not.toContain('leaver secret plan')
    db.prepare(`DELETE FROM agent_chat_messages WHERE user_id = ?`).run(LEAVER)
    db.prepare(`DELETE FROM agent_audit_log WHERE agent_slug = 'mine'`).run()
  })

  it('a stranger gets the same 404 as a missing agent, everywhere', async () => {
    const missing = await call(STRANGER, 'GET', '/agents/nope')
    for (const p of ['/agents/mine', '/agents/mine/messages', '/agents/mine/threads', '/agents/mine/high-agency', '/agents/mine/members']) {
      const r = await call(STRANGER, 'GET', p)
      expect(r.status, p).toBe(404)
      expect(r.json.error).toBe(missing.json.error.replace('nope', 'mine'))
    }
    expect((await call(STRANGER, 'POST', '/agents/mine/messages', { content: 'hi' })).status).toBe(404)
    expect(slugs((await call(STRANGER, 'GET', '/agents')).json)).toEqual([])
  })

  it('team levels: viewer reads, cannot send; outsider with no shared workspace sees nothing', async () => {
    expect((await call(VIEWER, 'GET', '/agents/crew/messages')).status).toBe(200)
    expect((await call(VIEWER, 'POST', '/agents/crew/messages', { content: 'hi' })).status).toBe(404)
    expect((await call(VIEWER, 'DELETE', '/agents/crew/messages')).status).toBe(404)
    const list = await call(MEMBER, 'GET', '/agents')
    expect(slugs(list.json)).toEqual(['crew'])
    expect(list.json.agents[0].access).toMatchObject({ visibility: 'team', level: 'member', member_count: 3 })
    getDb().prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('crew', ?, 'member')`).run(OUTSIDER)
    expect((await call(OUTSIDER, 'GET', '/agents/crew')).status).toBe(404)
  })

  it("an admin administers someone's Private agent but never reads its chat", async () => {
    const list = await call(ADMIN, 'GET', '/agents')
    expect(slugs(list.json)).toEqual(['crew', 'mine'])
    expect(list.json.agents.find((a: Loose) => a.slug === 'mine').access.level).toBe('none')
    expect((await call(ADMIN, 'GET', '/agents/mine')).status).toBe(200)
    expect((await call(ADMIN, 'GET', '/agents/mine/turn-limits')).status).toBe(200)
    expect((await call(ADMIN, 'GET', '/agents/mine/members')).status).toBe(200)
    expect((await call(ADMIN, 'GET', '/agents/mine/messages')).status).toBe(404)
    expect((await call(ADMIN, 'GET', '/agents/mine/threads')).status).toBe(404)
    expect((await call(ADMIN, 'POST', '/agents/mine/messages', { content: 'hi' })).status).toBe(404)
  })

  it('the sidebar and bot status only list agents the person can see', async () => {
    const side = await call(STRANGER, 'GET', '/sidebar')
    expect(side.status).toBe(200)
    expect(JSON.stringify(side.json)).not.toContain('"mine"')
    expect((await call(STRANGER, 'PATCH', '/sidebar/bots/mine', { pinned: true })).status).toBe(404)
  })
})

describe('switch on: members, visibility, owner', () => {
  beforeEach(() => setFlag('1'))

  it('the owner adds, changes and removes a member; every change is audited', async () => {
    let r = await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'viewer' })
    expect(r.status).toBe(200)
    expect(r.json.members.find((m: Loose) => m.user_id === STRANGER)).toMatchObject({ level: 'viewer', username: `u${STRANGER}` })
    r = await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'manager' })
    expect(r.status).toBe(200)
    r = await call(OWNER, 'DELETE', `/agents/crew/members/${STRANGER}`)
    expect(r.status).toBe(200)
    expect(audit('crew')).toEqual(['member_added', 'level_changed', 'member_removed'])
  })

  it('manager rules: no peer managers, no making managers; members and viewers cannot manage', async () => {
    expect((await call(MANAGER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'member' })).status).toBe(200)
    const peer = await call(MANAGER, 'PUT', `/agents/crew/members/${MANAGER}`, { level: 'viewer' })
    expect([peer.status, peer.json.code]).toEqual([403, 'manager_peer'])
    const promote = await call(MANAGER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'manager' })
    expect([promote.status, promote.json.code]).toEqual([403, 'owner_only_manager'])
    expect((await call(MEMBER, 'DELETE', `/agents/crew/members/${VIEWER}`)).status).toBe(404)
    expect((await call(VIEWER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'viewer' })).status).toBe(404)
  })

  it('refuses a person who shares no workspace with the agent, and the owner as a member row', async () => {
    const out = await call(OWNER, 'PUT', `/agents/crew/members/${OUTSIDER}`, { level: 'viewer' })
    expect([out.status, out.json.code]).toEqual([409, 'no_shared_workspace'])
    const self = await call(OWNER, 'PUT', `/agents/crew/members/${OWNER}`, { level: 'viewer' })
    expect([self.status, self.json.code]).toEqual([409, 'is_owner'])
  })

  it('writes need a browser person: a Bearer token is refused', async () => {
    const r = await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'viewer' }, { bearer: true })
    expect([r.status, r.json.code]).toEqual([403, 'browser_only'])
  })

  it('visibility: only the owner or an admin; going Private drops members; admins-only setting', async () => {
    expect((await call(MANAGER, 'PUT', '/agents/crew/visibility', { visibility: 'private' })).json.code).toBe('owner_only')
    const r = await call(OWNER, 'PUT', '/agents/crew/visibility', { visibility: 'private' })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ visibility: 'private', member_count: 0 })
    expect((await call(MEMBER, 'GET', '/agents/crew')).status).toBe(404)
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('team_agent_create_roles', 'admins')").run()
    const blocked = await call(OWNER, 'PUT', '/agents/mine/visibility', { visibility: 'team' })
    expect(blocked.json.code).toBe('team_admins_only')
    expect((await call(ADMIN, 'PUT', '/agents/mine/visibility', { visibility: 'team' })).status).toBe(200)
    getDb().prepare("DELETE FROM settings WHERE key = 'team_agent_create_roles'").run()
  })

  it('owner transfer: the new owner owns it, the old owner no longer reads a Private agent', async () => {
    const r = await call(OWNER, 'PUT', '/agents/mine/owner', { user_id: STRANGER })
    expect(r.status).toBe(200)
    expect((await call(STRANGER, 'GET', '/agents/mine/messages')).status).toBe(200)
    expect((await call(OWNER, 'GET', '/agents/mine/messages')).status).toBe(404)
    expect(audit('mine')).toContain('owner_transferred')
  })
})

describe('switch on: review fixes from card #903031', () => {
  beforeEach(() => setFlag('1'))
  const pending = (slug: string, user: number) =>
    (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_secret_requests WHERE agent_slug = ? AND user_id = ?').get(slug, user) as { n: number }).n

  it('F1: posting a secret into a chat needs member level; no access is the missing-agent 404 and writes nothing', async () => {
    const missing = await call(STRANGER, 'POST', '/agents/nope/secret-requests', { value: 'x'.repeat(24) })
    expect(missing.status).toBe(404)
    for (const [who, slug] of [[STRANGER, 'mine'], [VIEWER, 'crew'], [OUTSIDER, 'crew'], [ADMIN, 'mine']] as const) {
      const r = await call(who, 'POST', `/agents/${slug}/secret-requests`, { value: 'x'.repeat(24) })
      expect(r.status, `${who} ${slug}`).toBe(404)
      expect(r.json.error).toBe(missing.json.error.replace('nope', slug))
      expect(pending(slug, who)).toBe(0)
    }
    expect((await call(MEMBER, 'POST', '/agents/crew/secret-requests', { value: 'x'.repeat(24) })).status).not.toBe(404)
  })

  // F6 (card #903033): a secret form by id needs member level on its agent, not
  // only its own row. A demoted viewer, a removed member and a never-member get
  // the missing-form 404 and the row is not touched; switch off is unchanged.
  const f6Form = (status: 'pending' | 'saved') => {
    const row = createChatSecretRequest({ userId: MEMBER, slug: 'crew', lane: { kind: 'main' }, workspace: 'ops', raw: { name: `F6_${status.toUpperCase()}_TOKEN` } })
    if ('error' in row) throw new Error(row.error)
    if (status === 'saved') getDb().prepare(`UPDATE agent_chat_secret_requests SET status = 'saved', saved_scope = 'workspace' WHERE id = ?`).run(row.id)
    return row.id
  }
  const f6Status = (id: number) => (getDb().prepare('SELECT status FROM agent_chat_secret_requests WHERE id = ?').get(id) as { status: string }).status
  const f6LoseAccess: Array<[string, () => void]> = [
    ['demoted to viewer', () => getDb().prepare(`UPDATE agent_chat_bot_members SET level = 'viewer' WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)],
    ['removed', () => getDb().prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)],
    ['never a member', () => { getDb().prepare(`DELETE FROM agent_chat_bot_members WHERE slug = 'crew' AND user_id = ?`).run(MEMBER) }],
  ]
  async function f6Check(status: 'pending' | 'saved', method: string, path: (id: number) => string, after: string) {
    for (const [why, lose] of f6LoseAccess) {
      resetSharing()
      getDb().prepare('DELETE FROM agent_chat_secret_requests').run()
      const id = f6Form(status)
      expect((await call(MEMBER, 'GET', `/secret-requests/${id}`)).status, 'a member reads it').toBe(200)
      lose()
      expect((await call(MEMBER, method, path(id))).status, why).toBe(404)
      expect(f6Status(id), why).toBe(status)
    }
    // Switch off: the old own-row behaviour.
    setFlag(null)
    const id = f6Form(status)
    if (method !== 'DELETE') {
      expect((await call(MEMBER, method, path(id))).status).toBe(200)
      expect(f6Status(id)).toBe(after)
    }
    getDb().prepare('DELETE FROM agent_chat_secret_requests').run()
  }

  it('F6a: GET /secret-requests/:id needs member level on the agent', async () => {
    await f6Check('pending', 'GET', id => `/secret-requests/${id}`, 'pending')
  })

  it('F6b: POST /secret-requests/:id/cancel needs member level on the agent', async () => {
    await f6Check('pending', 'POST', id => `/secret-requests/${id}/cancel`, 'cancelled')
  })

  it('F6c: DELETE /secret-requests/:id/secret needs member level on the agent', async () => {
    await f6Check('saved', 'DELETE', id => `/secret-requests/${id}/secret`, 'saved')
  })

  it('F7: an outcome proposal by id needs the agent level too: viewer reads, member edits / discards / approves (card #903033)', async () => {
    const db = getDb()
    const id = Number(db.prepare(`INSERT INTO outcome_proposals (user_id, agent_slug, workspace, proposal_json) VALUES (?, 'crew', 'ops', '{"title":"F7"}')`).run(MEMBER).lastInsertRowid)
    const status = () => (db.prepare('SELECT status FROM outcome_proposals WHERE id = ?').get(id) as { status: string }).status
    expect((await call(MEMBER, 'GET', `/outcome-proposals/${id}`)).status).toBe(200)
    const writes = async (why: string) => {
      for (const [method, p] of [['PUT', ''], ['POST', '/discard'], ['POST', '/approve']] as const) {
        expect((await call(MEMBER, method, `/outcome-proposals/${id}${p}`, method === 'PUT' ? { proposal: { title: 'x' } } : {})).status, `${why} ${method} ${p}`).toBe(404)
      }
      expect(status(), why).toBe('pending')
    }
    // Viewer: still reads its own proposal, changes nothing.
    db.prepare(`UPDATE agent_chat_bot_members SET level = 'viewer' WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)
    expect((await call(MEMBER, 'GET', `/outcome-proposals/${id}`)).status).toBe(200)
    await writes('viewer')
    // Removed: the 404 on read too.
    db.prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)
    expect((await call(MEMBER, 'GET', `/outcome-proposals/${id}`)).status).toBe(404)
    await writes('removed')
    // Switch off: the old own-row behaviour.
    setFlag(null)
    expect((await call(MEMBER, 'POST', `/outcome-proposals/${id}/discard`, {})).status).toBe(200)
    expect(status()).toBe('discarded')
    db.prepare('DELETE FROM outcome_proposals').run()
  })

  it('F8: attachments and screenshots by id need viewer level; drafts by id need member level (card #903033 sweep)', async () => {
    const db = getDb()
    const att = Number(db.prepare(`INSERT INTO agent_chat_attachments (message_id, user_id, agent_slug, media_type, size, bytes) VALUES (1, ?, 'crew', 'image/png', 3, x'010203')`).run(MEMBER).lastInsertRowid)
    const shot = Number(db.prepare(`INSERT INTO agent_chat_sandbox_screenshots (user_id, agent_slug, final_url, size, bytes) VALUES (?, 'crew', 'https://example.test', 3, x'010203')`).run(MEMBER).lastInsertRowid)
    const draft = Number(db.prepare(`INSERT INTO agent_chat_drafts (user_id, agent_slug, kind, payload) VALUES (?, 'crew', 'email', '{"to":"a@example.test","subject":"s","body":"b"}')`).run(MEMBER).lastInsertRowid)
    const draftStatus = () => (db.prepare('SELECT status FROM agent_chat_drafts WHERE id = ?').get(draft) as { status: string }).status
    const reads = async () => [(await call(MEMBER, 'GET', `/attachments/${att}`)).status, (await call(MEMBER, 'GET', `/sandbox-screenshots/${shot}`)).status]
    const draftWrites = async () => [(await call(MEMBER, 'PUT', `/drafts/${draft}`, { subject: 'new' })).status, (await call(MEMBER, 'POST', `/drafts/${draft}/send`)).status, (await call(MEMBER, 'POST', `/drafts/${draft}/discard`)).status]
    expect(await reads()).toEqual([200, 200])
    // Viewer: reads, but cannot edit, send or discard a draft.
    db.prepare(`UPDATE agent_chat_bot_members SET level = 'viewer' WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)
    expect(await reads()).toEqual([200, 200])
    expect(await draftWrites()).toEqual([404, 404, 404])
    // Removed: nothing.
    db.prepare(`UPDATE agent_chat_bot_members SET revoked_at = datetime('now') WHERE slug = 'crew' AND user_id = ?`).run(MEMBER)
    expect(await reads()).toEqual([404, 404])
    expect(await draftWrites()).toEqual([404, 404, 404])
    expect(draftStatus()).toBe('draft')
    // Switch off: own row only, as before.
    setFlag(null)
    expect(await reads()).toEqual([200, 200])
    expect((await call(MEMBER, 'POST', `/drafts/${draft}/discard`)).status).toBe(200)
    expect(draftStatus()).toBe('discarded')
    for (const t of ['agent_chat_attachments', 'agent_chat_sandbox_screenshots', 'agent_chat_drafts']) db.prepare(`DELETE FROM ${t}`).run()
  })

  it('F2: a named key reads High Agency only for an agent its person can see, and changes it only as an admin', async () => {
    const keyFor = (id: number) => {
      const k = createAgentKey({ id, role: id === ADMIN ? 'admin' : 'member' }, { label: `k${id}`, scopes: ['board:read', 'agents:admin'] })
      if (!k.ok) throw new Error(k.error)
      return k.key.token
    }
    const keys = { stranger: keyFor(STRANGER), viewer: keyFor(VIEWER), member: keyFor(MEMBER), admin: keyFor(ADMIN) }
    // GET: a stranger on a Private agent and on a Team agent is the 404; viewer and member read the Team agent.
    expect((await call(STRANGER, 'GET', '/agents/mine/high-agency', undefined, { key: keys.stranger })).status).toBe(404)
    expect((await call(STRANGER, 'GET', '/agents/crew/high-agency', undefined, { key: keys.stranger })).status).toBe(404)
    expect((await call(VIEWER, 'GET', '/agents/mine/high-agency', undefined, { key: keys.viewer })).status).toBe(404)
    expect((await call(VIEWER, 'GET', '/agents/crew/high-agency', undefined, { key: keys.viewer })).status).toBe(200)
    expect((await call(MEMBER, 'GET', '/agents/crew/high-agency', undefined, { key: keys.member })).status).toBe(200)
    expect((await call(ADMIN, 'GET', '/agents/mine/high-agency', undefined, { key: keys.admin })).status).toBe(200)
    // The list route shows the same set.
    getDb().prepare(`INSERT OR IGNORE INTO agent_chat_high_agency (slug, enabled, level, workspace) VALUES ('mine', 0, 1, 'ops'), ('crew', 0, 1, 'ops')`).run()
    const listed = async (who: number, key: string) => ((await call(who, 'GET', '/high-agency', undefined, { key })).json.bots as Loose[]).map(b => b.slug).sort()
    expect(await listed(STRANGER, keys.stranger)).toEqual([])
    expect(await listed(VIEWER, keys.viewer)).toEqual(['crew'])
    expect(await listed(ADMIN, keys.admin)).toEqual(['crew', 'mine'])
    // PUT: only an install admin's key; non-member, viewer and member are refused before anything is read or written.
    for (const [who, key] of [[STRANGER, keys.stranger], [VIEWER, keys.viewer], [MEMBER, keys.member]] as const) {
      for (const slug of ['mine', 'crew']) {
        const r = await call(who, 'PUT', `/agents/${slug}/high-agency`, { enabled: true }, { key })
        expect([r.status, r.json.code], `${who} ${slug}`).toEqual([403, 'admin_required'])
      }
    }
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM agent_chat_high_agency WHERE enabled = 1").get() as { n: number }).n).toBe(0)
    getDb().prepare("DELETE FROM agent_chat_high_agency").run()
  })

  it('F4: a level change keeps can_approve; a can_approve change is audited', async () => {
    const approves = () => (getDb().prepare('SELECT can_approve FROM agent_chat_bot_members WHERE slug = ? AND user_id = ?').get('crew', STRANGER) as { can_approve: number }).can_approve
    expect((await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'viewer', can_approve: false })).status).toBe(200)
    expect(approves()).toBe(0)
    expect((await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'member' })).status).toBe(200)
    expect(approves()).toBe(0)
    expect((await call(OWNER, 'PUT', `/agents/crew/members/${STRANGER}`, { level: 'member', can_approve: true })).status).toBe(200)
    expect(approves()).toBe(1)
    expect(audit('crew')).toEqual(['member_added', 'level_changed', 'can_approve_changed'])
  })

  it('F5: deleting a user audits only their live member rows', async () => {
    const db = getDb()
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (90, 'gone', 'x', 'member')`).run()
    db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level, revoked_at) VALUES ('crew', 90, 'viewer', datetime('now'))`).run()
    db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('other-team', 'team', ?)`).run(OWNER)
    db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('other-team', 90, 'member')`).run()
    db.prepare('DELETE FROM users WHERE id = 90').run()
    expect(audit('crew')).toEqual([])
    expect(audit('other-team')).toEqual(['member_removed'])
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_members WHERE user_id = 90').get()).toEqual({ n: 0 })
    db.prepare("DELETE FROM agent_audit_log WHERE agent_slug = 'other-team'").run()
  })
})

describe('phase 3: team read path, member picker, promote preview', () => {
  function seedChats() {
    const db = getDb()
    db.prepare('DELETE FROM agent_chat_messages').run()
    db.prepare('DELETE FROM agent_chat_threads').run()
    const msg = db.prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, thread_id) VALUES (?, ?, ?, ?, ?)`)
    const a = Number(msg.run(OWNER, 'crew', 'user', 'owner asks', null).lastInsertRowid)
    msg.run(OWNER, 'crew', 'assistant', 'answer to owner', null)
    msg.run(MEMBER, 'crew', 'user', 'member asks', null)
    msg.run(OWNER, 'mine', 'user', 'private words', null)
    const t = Number(db.prepare(`INSERT INTO agent_chat_threads (user_id, agent_slug, title, parent_message_id) VALUES (?, 'crew', 'reply', ?)`).run(OWNER, a).lastInsertRowid)
    msg.run(OWNER, 'crew', 'user', 'in the thread', t)
    const hidden = Number(db.prepare(`INSERT INTO agent_chat_threads (user_id, agent_slug, title, hidden_from_team) VALUES (?, 'crew', 'kept private', 1)`).run(OWNER).lastInsertRowid)
    msg.run(OWNER, 'crew', 'user', 'hidden words', hidden)
    return { t, hidden }
  }

  it('switch off: the team routes are 404 and the preview / picker show nothing new', async () => {
    seedChats()
    expect((await call(MEMBER, 'GET', '/agents/crew/team/messages')).status).toBe(404)
  })

  it('switch off: every phase 3 route is the missing-agent 404 for everyone, with no usernames or counts (card #903039)', async () => {
    const { t } = seedChats()
    const missing = await call(OWNER, 'GET', '/agents/nope/members/candidates')
    expect(missing.status).toBe(404)
    const metaBefore = getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_meta').get() as { n: number }
    for (const slug of ['mine', 'crew']) {
      for (const who of [STRANGER, OUTSIDER, VIEWER, MEMBER, MANAGER, OWNER, ADMIN]) {
        for (const p of ['members/candidates', 'visibility/preview', 'team/messages', `team/threads/${t}`]) {
          const r = await call(who, 'GET', `/agents/${slug}/${p}`)
          expect([slug, who, p, r.status]).toEqual([slug, who, p, 404])
          expect(r.json).toEqual({ error: missing.json.error.replace('nope', slug) })
          expect(JSON.stringify(r.json)).not.toMatch(/candidates|username|u\d|messages|people/)
        }
        const bearer = await call(who, 'GET', `/agents/${slug}/members/candidates`, undefined, { bearer: true })
        expect(bearer.status).toBe(404)
        expect(bearer.json.candidates).toBeUndefined()
      }
    }
    const made = createAgentKey({ id: MEMBER, role: 'member' }, { label: 'k-off', scopes: ['board:read', 'agents:admin'] })
    if (!made.ok) throw new Error(made.error)
    const key = made.key.token
    for (const p of ['members/candidates', 'visibility/preview', 'team/messages', `team/threads/${t}`]) {
      expect([p, (await call(MEMBER, 'GET', `/agents/crew/${p}`, undefined, { key })).status]).toEqual([p, 404])
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_meta').get()).toEqual(metaBefore)
  })

  it('switch on: every level reads the merged feed with who sent each message; Private agents and strangers get 404', async () => {
    const { t, hidden } = seedChats()
    setFlag('1')
    const r = await call(VIEWER, 'GET', '/agents/crew/team/messages')
    expect(r.status).toBe(200)
    expect((r.json.messages as Loose[]).map(m => m.content)).toEqual(['owner asks', 'answer to owner', 'member asks'])
    expect((r.json.messages as Loose[]).map(m => m.sender.label)).toEqual([`u${OWNER}`, 'Bot crew', `u${MEMBER}`])
    const th = await call(MEMBER, 'GET', `/agents/crew/team/threads/${t}`)
    expect(th.status).toBe(200)
    expect((th.json.messages as Loose[]).map(m => m.content)).toEqual(['in the thread'])
    expect((await call(MEMBER, 'GET', `/agents/crew/team/threads/${hidden}`)).status).toBe(404)
    expect((await call(STRANGER, 'GET', '/agents/crew/team/messages')).status).toBe(404)
    expect((await call(OUTSIDER, 'GET', '/agents/crew/team/messages')).status).toBe(404)
    expect((await call(OWNER, 'GET', '/agents/mine/team/messages')).status).toBe(404)
    expect((await call(ADMIN, 'GET', '/agents/mine/team/messages')).status).toBe(404)
    expect((await call(MEMBER, 'GET', '/agents/crew/team/messages', undefined, { bearer: true })).status).toBe(200)
  })

  it('member picker: managers see people sharing a workspace, minus owner and members; members get 404', async () => {
    setFlag('1')
    const r = await call(MANAGER, 'GET', '/agents/crew/members/candidates')
    expect(r.status).toBe(200)
    expect((r.json.candidates as Loose[]).map(c => c.user_id).sort()).toEqual([ADMIN, STRANGER])
    expect((await call(MEMBER, 'GET', '/agents/crew/members/candidates')).status).toBe(404)
  })

  it('promote preview: owner / admin see counts of what turns visible; hidden threads are left out', async () => {
    seedChats()
    setFlag('1')
    const r = await call(OWNER, 'GET', '/agents/mine/visibility/preview')
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ messages: 1, threads: 0, people: 1 })
    const c = await call(OWNER, 'GET', '/agents/crew/visibility/preview')
    expect(c.json).toEqual({ messages: 4, threads: 1, people: 2 })
    expect((await call(MANAGER, 'GET', '/agents/crew/visibility/preview')).status).toBe(403)
    expect((await call(ADMIN, 'GET', '/agents/mine/visibility/preview')).status).toBe(200)
  })

  it('GET /agents/:slug carries access only while the switch is on', async () => {
    expect((await call(OWNER, 'GET', '/agents/mine')).json.agent.access).toBeUndefined()
    setFlag('1')
    expect((await call(OWNER, 'GET', '/agents/mine')).json.agent.access).toMatchObject({ visibility: 'private', level: 'owner' })
  })
})

describe('phase 4: who sent each message, auto-threads on Team agents, per-person unread', () => {
  const clear = () => { const db = getDb(); db.prepare('DELETE FROM agent_chat_messages').run(); db.prepare('DELETE FROM agent_chat_threads').run(); db.prepare('DELETE FROM agent_chat_team_reads').run() }

  it('every stored row records its sender; switch off: no thread is opened unless asked', async () => {
    clear()
    const r = await call(OWNER, 'POST', '/agents/crew/messages', { text: 'hello there' })
    expect(r.status).toBe(200)
    expect(r.json.auto_thread).toBeUndefined()
    const rows = getDb().prepare(`SELECT role, sender_kind, sender_user_id, via, thread_id FROM agent_chat_messages WHERE agent_slug = 'crew' ORDER BY id`).all() as Loose[]
    expect(rows[0]).toMatchObject({ role: 'user', sender_kind: 'person', sender_user_id: OWNER, via: 'web', thread_id: null })
    expect(rows.filter(x => x.role === 'assistant').every(x => x.sender_kind === 'agent')).toBe(true)
  })

  it('switch off: the read-mark route is the missing-agent 404 for every level and an API key, and writes nothing (card #903041)', async () => {
    clear()
    const missing = await call(OWNER, 'POST', '/agents/nope/team/threads/1/read')
    expect(missing.status).toBe(404)
    for (const slug of ['mine', 'crew']) {
      for (const who of [STRANGER, OUTSIDER, VIEWER, MEMBER, MANAGER, OWNER, ADMIN]) {
        const r = await call(who, 'POST', `/agents/${slug}/team/threads/1/read`)
        expect([slug, who, r.status]).toEqual([slug, who, 404])
        expect(r.json).toEqual({ error: missing.json.error.replace('nope', slug) })
      }
    }
    const made = createAgentKey({ id: MEMBER, role: 'member' }, { label: 'k-off-read', scopes: ['board:read', 'agents:admin'] })
    if (!made.ok) throw new Error(made.error)
    expect((await call(MEMBER, 'POST', '/agents/crew/team/threads/1/read', undefined, { key: made.key.token })).status).toBe(404)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_team_reads').get()).toEqual({ n: 0 })
  })

  it('switch on: two people ask a Team agent at once, each gets their own thread, the feed shows both', async () => {
    clear()
    setFlag('1')
    const [a, b] = await Promise.all([
      call(MEMBER, 'POST', '/agents/crew/messages', { text: 'question from member' }),
      call(MANAGER, 'POST', '/agents/crew/messages', { text: 'question from manager' }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.json.auto_thread?.thread_id).toBeTruthy()
    expect(b.json.auto_thread?.thread_id).toBeTruthy()
    expect(a.json.auto_thread.thread_id).not.toBe(b.json.auto_thread.thread_id)
    const feed = await call(VIEWER, 'GET', '/agents/crew/team/messages')
    const users = (feed.json.messages as Loose[]).filter(m => m.role === 'user')
    expect(users.map(m => m.sender.label).sort()).toEqual([`u${MEMBER}`, `u${MANAGER}`])
    expect(users.every(m => m.reply_thread && m.reply_thread.replies > 0 && m.reply_thread.unread > 0)).toBe(true)
    const tid = users[0].reply_thread.id
    expect((await call(VIEWER, 'POST', `/agents/crew/team/threads/${tid}/read`)).status).toBe(200)
    const again = await call(VIEWER, 'GET', '/agents/crew/team/messages')
    expect((again.json.messages as Loose[]).find(m => m.reply_thread?.id === tid).reply_thread.unread).toBe(0)
    // the asker's own read mark is separate
    const own = await call(MEMBER, 'GET', '/agents/crew/team/messages')
    expect((own.json.messages as Loose[]).find(m => m.reply_thread?.id === a.json.auto_thread.thread_id).reply_thread.unread).toBeGreaterThan(0)
  })

  it('switch on: a Private agent is not auto-threaded', async () => {
    clear()
    setFlag('1')
    const r = await call(OWNER, 'POST', '/agents/mine/messages', { text: 'just me' })
    expect(r.status).toBe(200)
    expect(r.json.auto_thread).toBeUndefined()
  })
})
