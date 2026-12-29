/**
 * Multiplayer agents phase 9 (obj 903028, spec §6.6, §5.6, §9.3): the agent's
 * Activity (audit log with filters) and its own secrets, by name only.
 *
 *   - switch off: every route is the missing-agent 404 and nothing is written;
 *   - only a manager / owner / install admin reads the log; a member, viewer or
 *     stranger gets the same 404;
 *   - filters (person, event, dates) and the keyset cursor; a bad filter is a 400;
 *   - an agent's own secret is stored on its identity user, never returned, and
 *     each change is an audit row; a Private agent has none; a Bearer token cannot write;
 *   - a Team agent's chat broker call acts as the agent's identity, for the asker.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-audit'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 13).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-agent-audit-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59953'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-audit-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { default: adminUsersRouter } = await import('./admin-users.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { chatBrokerUserFor } = await import('../services/agent-chat/agent-team-admin.js')
const { recordBrokerUse } = await import('../services/secrets-broker.js')
const { setSecret } = await import('../services/secrets-store.js')
const connectorTools = await import('../services/agent-chat/chat-connector-tools.js')
const { recordAgentAudit } = await import('../services/agent-chat/agent-access.js')

const ADMIN = 1
const OWNER = 2
const MEMBER = 4
const MANAGER = 5
const STRANGER = 6
const VIEWER = 7

type Loose = any

let server: http.Server
let baseUrl: string

function tokenFor(id: number) {
  const role = id === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(as: number, method: string, p: string, body?: unknown, opts: { bearer?: boolean; base?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${tokenFor(as)}`
  else headers.Cookie = `token=${tokenFor(as)}`
  const res = await fetch(`${baseUrl}${opts.base ?? '/api/agent-chat'}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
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

function reset() {
  const db = getDb()
  db.prepare('DELETE FROM agent_chat_bot_members').run()
  db.prepare('DELETE FROM agent_chat_bot_meta').run()
  db.prepare(`DELETE FROM user_google_connections`).run()
  db.prepare(`DELETE FROM secrets WHERE scope_type IN ('user', 'workspace_user')`).run()
  db.prepare(`DELETE FROM agent_chat_bot_secret_grants`).run()
  db.prepare(`DELETE FROM users WHERE kind = 'agent'`).run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('other', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, ?)`)
  add.run('crew', MEMBER, 'member'); add.run('crew', MANAGER, 'manager'); add.run('crew', VIEWER, 'viewer')
  db.prepare('DELETE FROM agent_audit_log').run()
}

const identityOf = (slug: string) => getDb().prepare('SELECT identity_user_id, identity_email FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as { identity_user_id: number | null; identity_email: string | null }

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, MEMBER, MANAGER, STRANGER, VIEWER]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role, email) VALUES (?, ?, 'x', ?, ?)`)
      .run(id, `u${id}`, id === ADMIN ? 'admin' : 'member', id === ADMIN ? 'boss@example.com' : `u${id}@example.com`)
  }
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'ops')`).run()
  for (const id of [OWNER, MEMBER, MANAGER, STRANGER, VIEWER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ops', 'member', 'all')`).run(id)
  }
  for (const slug of ['mine', 'crew', 'other']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives, email]\n`)
    grantBotWorkspace(slug, 'ops', 'test')
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  app.use('/api/admin/users', adminUsersRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})


beforeEach(() => { setFlag(null); reset() })

const VALUE = 'sk_live_' + 'AGENTOWNVALUE0000000000000001'
const seed = (event: string, actor: number | null, ts: string, extra: Record<string, unknown> = {}) =>
  getDb().prepare(`INSERT INTO agent_audit_log (ts, agent_slug, actor_user_id, actor_kind, event, detail, acting_for_user_id) VALUES (?, 'crew', ?, ?, ?, ?, ?)`)
    .run(ts, actor, actor === null ? 'system' : 'person', event, JSON.stringify(extra), (extra.acting_for as number | undefined) ?? null)

describe('phase 9: switch off', () => {
  it('every route is 404 and nothing is written', async () => {
    for (const [m, p, b] of [
      ['GET', '/agents/crew/audit'], ['GET', '/agents/crew/agent-secrets'],
      ['PUT', '/agents/crew/agent-secrets/ACME_KEY', { value: VALUE }], ['DELETE', '/agents/crew/agent-secrets/ACME_KEY'],
    ] as Array<[string, string, unknown?]>) {
      expect((await call(OWNER, m, p, b)).status).toBe(404)
    }
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM secrets WHERE scope_type = 'user'").get()).toEqual({ n: 0 })
    expect(chatBrokerUserFor('crew', MEMBER)).toBe(MEMBER)
  })

  // obj 903501 (review F2): the two write routes check the switch before the browser check.
  it('a Bearer token gets the missing-agent 404 on both write routes, the same as for an agent that does not exist', async () => {
    const missing = await call(OWNER, 'GET', '/agents/no-such-agent/audit')
    expect(missing.status).toBe(404)
    for (const slug of ['crew', 'no-such-agent']) {
      for (const [m, b] of [['PUT', { value: VALUE }], ['DELETE', undefined]] as Array<[string, unknown]>) {
        const r = await call(OWNER, m, `/agents/${slug}/agent-secrets/ACME_KEY`, b, { bearer: true })
        expect(r.status).toBe(404)
        expect(r.json).toEqual({ error: missing.json.error.replace('no-such-agent', slug) })
      }
    }
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM secrets WHERE scope_type = 'user'").get()).toEqual({ n: 0 })
  })
})

describe('phase 9: the Activity log', () => {
  it('only a manager, the owner or an install admin reads it', async () => {
    setFlag('1')
    seed('member_added', OWNER, '2026-12-10 10:00:00')
    for (const who of [OWNER, MANAGER, ADMIN]) expect((await call(who, 'GET', '/agents/crew/audit')).status).toBe(200)
    for (const who of [MEMBER, VIEWER, STRANGER]) expect((await call(who, 'GET', '/agents/crew/audit')).status).toBe(404)
  })

  it('filters by person, event and dates; pages newest first; names the person an outside agent acted for', async () => {
    setFlag('1')
    seed('member_added', OWNER, '2026-12-10 10:00:00', { level: 'member' })
    seed('message_sent', MEMBER, '2026-12-11 09:00:00', { acting_for: MEMBER })
    seed('approval_granted', MANAGER, '2026-12-12 12:00:00')
    seed('policy_changed', OWNER, '2026-12-13 08:00:00')
    const all = await call(OWNER, 'GET', '/agents/crew/audit')
    expect(all.json.entries.map((e: Loose) => e.event)).toEqual(['policy_changed', 'approval_granted', 'message_sent', 'member_added'])
    expect(all.json.events).toEqual(['approval_granted', 'member_added', 'message_sent', 'policy_changed'])
    expect(all.json.entries[2]).toMatchObject({ actor: { user_id: MEMBER, name: `u${MEMBER}`, kind: 'person' }, acting_for: { user_id: MEMBER, name: `u${MEMBER}` } })
    expect(all.json.entries[3].detail).toEqual({ level: 'member' })
    expect((await call(OWNER, 'GET', `/agents/crew/audit?actor=${OWNER}`)).json.entries.map((e: Loose) => e.event)).toEqual(['policy_changed', 'member_added'])
    expect((await call(OWNER, 'GET', '/agents/crew/audit?event=approval_granted')).json.entries).toHaveLength(1)
    expect((await call(OWNER, 'GET', '/agents/crew/audit?since=2026-12-11&until=2026-12-12')).json.entries.map((e: Loose) => e.event))
      .toEqual(['approval_granted', 'message_sent'])
    const p1 = await call(OWNER, 'GET', '/agents/crew/audit?limit=3')
    expect(p1.json.entries).toHaveLength(3)
    expect(p1.json.next_before_id).toBe(p1.json.entries[2].id)
    const p2 = await call(OWNER, 'GET', `/agents/crew/audit?limit=3&before_id=${p1.json.next_before_id}`)
    expect(p2.json.entries.map((e: Loose) => e.event)).toEqual(['member_added'])
    expect(p2.json.next_before_id).toBeNull()
    // A repeated filter is refused, never dropped (obj 903501, review F3).
    const repeated = ['event=policy_changed&event=member_added', 'actor=2&actor=4', 'since=2026-12-11&since=2026-12-12', 'limit=1&limit=2']
    for (const bad of ['since=yesterday', 'actor=me', 'event=DROP%20TABLE', 'limit=-1', ...repeated]) {
      expect((await call(OWNER, 'GET', `/agents/crew/audit?${bad}`)).status).toBe(400)
    }
  })

  it('another agent\'s rows never show', async () => {
    setFlag('1')
    recordAgentAudit({ slug: 'other', event: 'member_added', actor_user_id: OWNER, actor_kind: 'person' })
    expect((await call(OWNER, 'GET', '/agents/crew/audit')).json.entries).toEqual([])
  })
})

describe('phase 9: the agent\'s own secrets, by name only', () => {
  it('a manager sets, replaces and removes one; no response carries the value; each change is audited', async () => {
    setFlag('1')
    const set = await call(MANAGER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: VALUE })
    expect(set.status).toBe(200)
    expect(set.json.secrets).toEqual([expect.objectContaining({ name: 'ACME_API_KEY', source: 'own', workspace: null })])
    expect(JSON.stringify(set.json)).not.toContain(VALUE)
    const row = getDb().prepare("SELECT user_id, value_encrypted FROM secrets WHERE scope_type = 'user' AND key = 'ACME_API_KEY'").get() as Loose
    expect(row.user_id).toBe(identityOf('crew').identity_user_id)
    expect(row.value_encrypted).not.toContain(VALUE)
    await call(OWNER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: `${VALUE}2` })
    getDb().prepare(`INSERT INTO agent_chat_bot_secret_grants (slug, workspace, secret_name, hosts, methods) VALUES ('crew', 'ops', 'SHARED_TOKEN', '["api.example.com"]', '["GET"]')`).run()
    const list = await call(ADMIN, 'GET', '/agents/crew/agent-secrets')
    expect(list.json.secrets.map((s: Loose) => `${s.source}:${s.name}`)).toEqual(['own:ACME_API_KEY', 'grant:SHARED_TOKEN'])
    const del = await call(OWNER, 'DELETE', '/agents/crew/agent-secrets/ACME_API_KEY')
    expect(del.json.secrets.map((s: Loose) => s.name)).toEqual(['SHARED_TOKEN'])
    expect((await call(OWNER, 'DELETE', '/agents/crew/agent-secrets/ACME_API_KEY')).status).toBe(404)
    const changes = (getDb().prepare("SELECT detail FROM agent_audit_log WHERE agent_slug = 'crew' AND event = 'secret_grant_changed' ORDER BY id").all() as Array<{ detail: string }>).map(r => JSON.parse(r.detail).change)
    expect(changes).toEqual(['set', 'replaced', 'removed'])
    expect(JSON.stringify(getDb().prepare('SELECT detail FROM agent_audit_log').all())).not.toContain(VALUE)
  })

  it('a member, viewer or bearer token cannot write; a Private agent has none; a bad name is refused', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: VALUE })).status).toBe(404)
    expect((await call(VIEWER, 'GET', '/agents/crew/agent-secrets')).status).toBe(404)
    expect((await call(OWNER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: VALUE }, { bearer: true })).status).toBe(403)
    expect((await call(OWNER, 'PUT', '/agents/mine/agent-secrets/ACME_API_KEY', { value: VALUE })).status).toBe(400)
    expect((await call(OWNER, 'PUT', '/agents/crew/agent-secrets/lower-case', { value: VALUE })).status).toBe(400)
    expect((await call(OWNER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: '  ' })).status).toBe(400)
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM secrets WHERE scope_type = 'user'").get()).toEqual({ n: 0 })
  })
})

// obj 903501 (review F1): a stored agent secret is removable in both ways, and goes with its identity or agent.
describe('phase 9 review fix: an agent\'s own secret is never stranded', () => {
  const secretRows = (uid: number) => getDb().prepare('SELECT scope_type, key FROM secrets WHERE user_id = ? ORDER BY scope_type, key').all(uid)

  it('a Team agent made Private again can still have its own secret removed; a refused call removes nothing', async () => {
    setFlag('1')
    expect((await call(MANAGER, 'PUT', '/agents/crew/agent-secrets/STRAND_KEY', { value: VALUE })).status).toBe(200)
    const uid = identityOf('crew').identity_user_id as number
    expect((await call(OWNER, 'PUT', '/agents/crew/visibility', { visibility: 'private' })).status).toBe(200)
    // Storing a new one still needs a Team agent.
    expect((await call(OWNER, 'PUT', '/agents/crew/agent-secrets/NEW_KEY', { value: VALUE })).json.code).toBe('not_team')
    const missing = await call(OWNER, 'DELETE', '/agents/no-such-agent/agent-secrets/STRAND_KEY')
    expect(missing.status).toBe(404)
    for (const who of [MEMBER, VIEWER, STRANGER]) {
      const r = await call(who, 'DELETE', '/agents/crew/agent-secrets/STRAND_KEY')
      expect(r.status).toBe(404)
      expect(r.json).toEqual({ error: missing.json.error.replace('no-such-agent', 'crew') })
    }
    const bearer = await call(OWNER, 'DELETE', '/agents/crew/agent-secrets/STRAND_KEY', undefined, { bearer: true })
    expect(bearer.status).toBe(403)
    expect(bearer.json.code).toBe('browser_only')
    expect(secretRows(uid)).toEqual([{ scope_type: 'user', key: 'STRAND_KEY' }])
    const del = await call(OWNER, 'DELETE', '/agents/crew/agent-secrets/STRAND_KEY')
    expect(del.status).toBe(200)
    expect(del.json.secrets).toEqual([])
    expect(secretRows(uid)).toEqual([])
    expect((await call(OWNER, 'DELETE', '/agents/crew/agent-secrets/STRAND_KEY')).status).toBe(404)
    // While it is a Team agent a manager removes one too.
    await call(OWNER, 'PUT', '/agents/crew/visibility', { visibility: 'team' })
    getDb().prepare(`INSERT OR REPLACE INTO agent_chat_bot_members (slug, user_id, level) VALUES ('crew', ?, 'manager')`).run(MANAGER)
    await call(OWNER, 'PUT', '/agents/crew/agent-secrets/STRAND_KEY', { value: VALUE })
    await call(OWNER, 'PUT', '/agents/crew/visibility', { visibility: 'private' })
    expect((await call(ADMIN, 'DELETE', '/agents/crew/agent-secrets/STRAND_KEY')).status).toBe(200)
    expect(secretRows(uid)).toEqual([])
  })

  it('"Remove identity" removes the identity user\'s secrets (both scopes), audited by name only', async () => {
    setFlag('1')
    await call(MANAGER, 'PUT', '/agents/crew/agent-secrets/ACME_API_KEY', { value: VALUE })
    const uid = identityOf('crew').identity_user_id as number
    setSecret({ scope: { scopeType: 'workspace_user', workspace: 'ops', userId: uid }, key: 'OPS_ONLY_KEY', value: VALUE, actorUserId: OWNER, source: 'api' })
    // A person's own secret of the same name is not the agent's and must stay.
    setSecret({ scope: { scopeType: 'user', userId: MEMBER }, key: 'ACME_API_KEY', value: VALUE, actorUserId: MEMBER, source: 'api' })
    expect(secretRows(uid)).toHaveLength(2)
    expect((await call(OWNER, 'DELETE', '/agents/crew/identity')).status).toBe(200)
    expect(secretRows(uid)).toEqual([])
    expect(secretRows(MEMBER)).toEqual([{ scope_type: 'user', key: 'ACME_API_KEY' }])
    const audit = getDb().prepare("SELECT detail FROM agent_audit_log WHERE agent_slug = 'crew' AND event = 'identity_changed' ORDER BY id DESC LIMIT 1").get() as { detail: string }
    expect(JSON.parse(audit.detail)).toMatchObject({ step: 'removed', secrets_removed: ['ACME_API_KEY', 'OPS_ONLY_KEY'] })
    expect(audit.detail).not.toContain(VALUE)
    const storeLog = getDb().prepare("SELECT COUNT(*) AS n FROM secret_access_log WHERE action = 'delete' AND key IN ('ACME_API_KEY', 'OPS_ONLY_KEY') AND scope LIKE '%' || ?").get(String(uid)) as { n: number }
    expect(storeLog.n).toBe(2)
  })

  it('deleting the agent leaves no row in secrets for its identity user', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/other/agent-secrets/ACME_API_KEY', { value: VALUE })
    const uid = identityOf('other').identity_user_id as number
    setSecret({ scope: { scopeType: 'workspace_user', workspace: 'ops', userId: uid }, key: 'OPS_ONLY_KEY', value: VALUE, actorUserId: OWNER, source: 'api' })
    expect(secretRows(uid)).toHaveLength(2)
    try {
      expect((await call(ADMIN, 'DELETE', '/agents/other')).status).toBe(200)
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(uid)).toEqual({ n: 0 })
      expect(secretRows(uid)).toEqual([])
      const audit = getDb().prepare("SELECT detail FROM agent_audit_log WHERE agent_slug = 'other' AND event = 'identity_changed' ORDER BY id DESC LIMIT 1").get() as { detail: string }
      expect(JSON.parse(audit.detail)).toMatchObject({ step: 'agent_deleted', secrets_removed: ['ACME_API_KEY', 'OPS_ONLY_KEY'] })
      expect(audit.detail).not.toContain(VALUE)
    } finally {
      // Put the agent file back for the tests that follow.
      fs.mkdirSync(path.join(TMP_AGENTS, 'other'), { recursive: true })
      fs.writeFileSync(path.join(TMP_AGENTS, 'other', 'agent.yaml'), 'name: Bot other\nsystem_prompt: You help.\ntools: [list_objectives, email]\n')
    }
  })
})

describe('phase 9: who a chat broker call acts as', () => {
  it('a Team agent acts as its identity user; a Private agent as the person asking', () => {
    setFlag('1')
    const uid = chatBrokerUserFor('crew', MEMBER)
    expect(uid).toBe(identityOf('crew').identity_user_id)
    expect(uid).not.toBe(MEMBER)
    expect(chatBrokerUserFor('mine', OWNER)).toBe(OWNER)
  })

  it('the broker audit line names the person it acted for', () => {
    const outcome = { audit: { secrets: ['ACME_API_KEY'], scopes: [], host: 'api.example.com', method: 'GET', status: 'rejected:test', workspace: 'ops' } } as Loose
    recordBrokerUse(outcome, { userId: 99, isAdmin: false, workspaces: ['ops'], bot: true } as Loose, { auth: 'chat', key_last4: 'bot:crew', username: 'u4', acting_for_user_id: MEMBER })
    const meta = JSON.parse((getDb().prepare("SELECT metadata FROM activity_log WHERE title = 'secrets_broker_use' ORDER BY id DESC LIMIT 1").get() as { metadata: string }).metadata)
    expect(meta).toMatchObject({ user_id: 99, acting_for_user_id: MEMBER })
  })

  // obj 903501 (review F4): user_id and username name the same account; the asker is in acting_for_*.
  it('a Team agent\'s broker line names the agent identity as the caller and the asker as acting_for', () => {
    setFlag('1')
    const uid = chatBrokerUserFor('crew', MEMBER)
    const id = connectorTools.chatBrokerUseIdentity('crew', { id: MEMBER, username: `u${MEMBER}` }, uid)
    expect(id).toEqual({ auth: 'chat', key_last4: 'bot:crew', username: 'agent:crew', acting_for_user_id: MEMBER, acting_for_username: `u${MEMBER}` })
    const outcome = { audit: { secrets: ['ACME_API_KEY'], scopes: [], host: 'api.example.com', method: 'GET', status: 'rejected:test', workspace: 'ops' } } as Loose
    recordBrokerUse(outcome, { userId: uid, isAdmin: false, workspaces: ['ops'], bot: true } as Loose, id)
    const row = getDb().prepare("SELECT detail, metadata FROM activity_log WHERE title = 'secrets_broker_use' ORDER BY id DESC LIMIT 1").get() as { detail: string; metadata: string }
    expect(JSON.parse(row.metadata)).toMatchObject({ user_id: uid, username: 'agent:crew', acting_for_user_id: MEMBER, acting_for_username: `u${MEMBER}` })
    expect(row.detail.startsWith('agent:crew used ')).toBe(true)
    // A Private agent (or the switch off): the person, with no acting_for fields, as before.
    expect(connectorTools.chatBrokerUseIdentity('mine', { id: OWNER, username: `u${OWNER}` }, chatBrokerUserFor('mine', OWNER)))
      .toEqual({ auth: 'chat', key_last4: 'bot:mine', username: `u${OWNER}` })
  })
})
