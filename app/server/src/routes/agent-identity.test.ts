/**
 * Multiplayer agents phase 6 (obj 903028, spec §4.4 + §9.1): a Team agent's own
 * identity user and Gmail setup.
 *
 *   - switch off / Private agent: nothing is created, writes are refused;
 *   - step 1 (address): allowed domain only, never a person's address or another
 *     agent's; creates ONE `users` row with kind 'agent' that cannot sign in;
 *   - step 2 (connect): needs the address; the consent URL carries it (state +
 *     login_hint);
 *   - step 3 (callback check): stores only when the account that signed in IS the
 *     address; a person's own connect is unchanged;
 *   - mail tools: a Team agent reads only its own mailbox, never a member's;
 *   - the identity user is out of login and Settings → Users.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-identity'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-identity-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59949'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-identity-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret'
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { default: adminUsersRouter } = await import('./admin-users.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { agentMailboxUser, checkIdentityCallback } = await import('../services/agent-chat/agent-identity.js')
const { stateExpectedEmail, verifyState, upsert, __setFetchForTests, REVOKE_ENDPOINT } = await import('../services/user-google-connections.js')

const ADMIN = 1
const OWNER = 2
const MEMBER = 4
const MANAGER = 5
const STRANGER = 6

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
  db.prepare(`DELETE FROM users WHERE kind = 'agent'`).run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('other', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, ?)`)
  add.run('crew', MEMBER, 'member'); add.run('crew', MANAGER, 'manager')
  db.prepare('DELETE FROM agent_audit_log').run()
}

/** Store a Google grant for a user (no network): what the real callback writes. */
function connectGoogle(userId: number, email: string) {
  getDb().prepare(
    `INSERT INTO user_google_connections (user_id, google_email, refresh_token_encrypted, scopes, client_id)
     VALUES (?, ?, ?, 'openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose', 'test-client-id')`,
  ).run(userId, email, 'not-a-real-token') // never decrypted here: no Google call is made
}

/** Store a grant with a real (encrypted) refresh token, so a revoke has something to send. Still no network. */
function connectGoogleRevocable(userId: number, email: string) {
  upsert(userId, { googleEmail: email, googleSub: `sub-${userId}`, refreshToken: 'fake-refresh-token', scopes: 'openid', clientId: 'test-client-id' })
}

/** Every call the server makes "to Google" lands here. Nothing leaves the process. */
let googleCalls: string[] = []
function fakeGoogle() {
  googleCalls = []
  __setFetchForTests(async (url: string) => {
    googleCalls.push(url)
    return new Response('{}', { status: 200 })
  })
}

/** A Team agent on disk + its meta row, made per test because the test deletes it. */
function installTeamAgent(slug: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives, email]\n`)
  grantBotWorkspace(slug, 'ops', 'test')
  getDb().prepare(`INSERT OR REPLACE INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES (?, 'team', ?)`).run(slug, OWNER)
}
function uninstallAgent(slug: string) {
  fs.rmSync(path.join(TMP_AGENTS, slug), { recursive: true, force: true })
  fs.rmSync(path.join(TMP_AGENTS, '.deleted'), { recursive: true, force: true })
}
const agentUsers = (slug: string) => getDb().prepare("SELECT id FROM users WHERE kind = 'agent' AND agent_slug = ?").all(slug) as Array<{ id: number }>
const grantsOf = (userId: number) => (getDb().prepare('SELECT COUNT(*) AS n FROM user_google_connections WHERE user_id = ?').get(userId) as { n: number }).n

const audit = (slug: string) => (getDb().prepare('SELECT event FROM agent_audit_log WHERE agent_slug = ? ORDER BY id').all(slug) as Array<{ event: string }>).map(r => r.event)
const identityOf = (slug: string) => getDb().prepare('SELECT identity_user_id, identity_email FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as { identity_user_id: number | null; identity_email: string | null }

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, MEMBER, MANAGER, STRANGER]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role, email) VALUES (?, ?, 'x', ?, ?)`)
      .run(id, `u${id}`, id === ADMIN ? 'admin' : 'member', id === ADMIN ? 'boss@example.com' : `u${id}@example.com`)
  }
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'ops')`).run()
  for (const id of [OWNER, MEMBER, MANAGER, STRANGER]) {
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
  __setFetchForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => { setFlag(null); reset(); fakeGoogle() })

describe('switch off and Private agents', () => {
  it('switch off: the status read is the missing-agent 404, every write is 409, and nothing is created', async () => {
    // No ownership row yet: a read with the switch off must not create one.
    getDb().prepare(`DELETE FROM agent_chat_bot_meta WHERE slug = 'other'`).run()
    for (const as of [OWNER, ADMIN]) {
      const s = await call(as, 'GET', '/agents/other/identity')
      expect(s.status).toBe(404)
      expect(s.json).toEqual({ error: 'No agent "other" on this install' })
    }
    expect(getDb().prepare(`SELECT COUNT(*) AS n FROM agent_chat_bot_meta WHERE slug = 'other'`).get()).toEqual({ n: 0 })
    expect((await call(OWNER, 'GET', '/agents/crew/identity')).status).toBe(404)
    const r = await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('multiplayer_disabled')
    for (const [method, p] of [['POST', '/agents/crew/identity/google/connect'], ['POST', '/agents/crew/identity/check'], ['DELETE', '/agents/crew/identity']] as const) {
      const w = await call(OWNER, method, p, {})
      expect(w.status).toBe(409)
      expect(w.json.code).toBe('multiplayer_disabled')
    }
    expect(audit('crew')).toEqual([])
    expect((await call(ADMIN, 'GET', '/agent-identities', undefined, { base: '/api/admin/users' })).status).toBe(404)
    expect(identityOf('crew')).toEqual({ identity_user_id: null, identity_email: null })
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM users WHERE kind = 'agent'").get()).toEqual({ n: 0 })
  })

  it('a Private agent gets no mailbox of its own', async () => {
    setFlag('1')
    const r = await call(OWNER, 'PUT', '/agents/mine/identity/email', { email: 'ai@example.com' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('not_team')
  })
})

describe('step 1: the mailbox address', () => {
  it('creates one identity user that cannot sign in, and audits the change', async () => {
    setFlag('1')
    const r = await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: ' AI@Example.com ' })
    expect(r.status).toBe(200)
    expect(r.json.identity_email).toBe('ai@example.com')
    const { identity_user_id: uid } = identityOf('crew')
    const u = getDb().prepare('SELECT kind, agent_slug, role, email, password_hash FROM users WHERE id = ?').get(uid) as Loose
    expect(u).toMatchObject({ kind: 'agent', agent_slug: 'crew', role: 'member', email: null })
    expect(String(u.password_hash).startsWith('$2')).toBe(false)
    // Same agent again: the same identity user, not a second one.
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'bot@example.com' })
    expect(identityOf('crew').identity_user_id).toBe(uid)
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM users WHERE kind = 'agent'").get()).toEqual({ n: 1 })
    expect(audit('crew').filter(e => e === 'identity_changed')).toHaveLength(2)
  })

  it('refuses a bad address, another domain, a person\'s address and another agent\'s', async () => {
    setFlag('1')
    const put = (email: string) => call(OWNER, 'PUT', '/agents/crew/identity/email', { email })
    expect((await put('not an email')).json.code).toBe('bad_email')
    expect((await put('ai@elsewhere.com')).json.code).toBe('domain_not_allowed')
    expect((await put('u4@example.com')).json.code).toBe('email_is_a_person')
    connectGoogle(MEMBER, 'personal@example.com')
    expect((await put('personal@example.com')).json.code).toBe('email_is_a_person')
    expect((await call(OWNER, 'PUT', '/agents/other/identity/email', { email: 'shared@example.com' })).status).toBe(200)
    expect((await put('shared@example.com')).json.code).toBe('email_used_by_agent')
    expect(identityOf('crew').identity_email).toBeNull()
  })

  it('settings.agent_identity_email_domains decides the allowed domains when set', async () => {
    setFlag('1')
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_identity_email_domains', 'agents.example.org')").run()
    try {
      expect((await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })).json.code).toBe('domain_not_allowed')
      expect((await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@agents.example.org' })).status).toBe(200)
    } finally {
      getDb().prepare("DELETE FROM settings WHERE key = 'agent_identity_email_domains'").run()
    }
  })

  it('a member is 404, a bearer token 403, a manager and an admin may', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })).status).toBe(404)
    expect((await call(STRANGER, 'GET', '/agents/crew/identity')).status).toBe(404)
    expect((await call(MANAGER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' }, { bearer: true })).status).toBe(403)
    expect((await call(MANAGER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })).status).toBe(200)
    expect((await call(ADMIN, 'GET', '/agents/crew/identity')).status).toBe(200)
  })
})

describe('step 2 + 3: Google sign-in as the mailbox', () => {
  it('connect needs the address first, then signs the expected address into the state', async () => {
    setFlag('1')
    const before = await call(OWNER, 'POST', '/agents/crew/identity/google/connect')
    expect(before.status).toBe(400)
    expect(before.json.code).toBe('no_address')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const r = await call(OWNER, 'POST', '/agents/crew/identity/google/connect')
    expect(r.status).toBe(200)
    const url = new URL(r.json.auth_url)
    expect(url.searchParams.get('login_hint')).toBe('ai@example.com')
    expect(url.searchParams.get('scope')).toContain('gmail.compose')
    expect(url.searchParams.get('scope')).not.toContain('gmail.send')
    const state = url.searchParams.get('state')!
    expect(verifyState(state)).toBe(identityOf('crew').identity_user_id)
    expect(stateExpectedEmail(state)).toBe('ai@example.com')
  })

  it('the callback check: only the expected account is stored; anything else names who signed in', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    expect(checkIdentityCallback(uid, 'ai@example.com', 'boss@example.com')).toEqual({ ok: false, error: 'wrong_account', signed_in_as: 'boss@example.com' })
    expect(audit('crew')).toContain('identity_failed')
    expect(checkIdentityCallback(uid, null, 'ai@example.com')).toEqual({ ok: false, error: 'identity_changed' })
    expect(checkIdentityCallback(uid, 'old@example.com', 'old@example.com')).toEqual({ ok: false, error: 'identity_changed' })
    expect(checkIdentityCallback(uid, 'ai@example.com', 'AI@example.com')).toEqual({ ok: true })
    expect(audit('crew')).toContain('identity_connected')
    // A person's own connect is untouched.
    expect(checkIdentityCallback(MEMBER, null, 'anything@example.org')).toEqual({ ok: true })
    // A person's id with an expected address (forged / stale) never stores.
    expect(checkIdentityCallback(MEMBER, 'ai@example.com', 'ai@example.com')).toEqual({ ok: false, error: 'identity_changed' })
  })

  it('changing the address drops a grant for the old mailbox', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    connectGoogle(uid, 'ai@example.com')
    expect((await call(OWNER, 'GET', '/agents/crew/identity')).json.google).toMatchObject({ connected: true, matches: true })
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'bot@example.com' })
    expect((await call(OWNER, 'GET', '/agents/crew/identity')).json.google.connected).toBe(false)
  })
})

describe('whose mailbox the mail tools use', () => {
  it('switch off or a Private agent: the person\'s own; a Team agent: only its own connected mailbox', async () => {
    expect(agentMailboxUser('crew', MEMBER)).toBe(MEMBER)
    setFlag('1')
    expect(agentMailboxUser('mine', OWNER)).toBe(OWNER)
    expect(agentMailboxUser('crew', MEMBER)).toBeNull()
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    expect(agentMailboxUser('crew', MEMBER)).toBeNull()
    const uid = identityOf('crew').identity_user_id!
    connectGoogle(uid, 'someone-else@example.com')
    expect(agentMailboxUser('crew', MEMBER)).toBeNull()
    getDb().prepare('DELETE FROM user_google_connections WHERE user_id = ?').run(uid)
    connectGoogle(uid, 'ai@example.com')
    expect(agentMailboxUser('crew', MEMBER)).toBe(uid)
  })

  it('removing the identity revokes the grant and forgets the address', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    connectGoogle(identityOf('crew').identity_user_id!, 'ai@example.com')
    const r = await call(OWNER, 'DELETE', '/agents/crew/identity')
    expect(r.status).toBe(200)
    expect(r.json.identity_email).toBeNull()
    expect(r.json.google.connected).toBe(false)
    expect(agentMailboxUser('crew', MEMBER)).toBeNull()
  })
})

describe('the identity user is not a person', () => {
  it('Settings → Users leaves it out, lists it apart, and refuses to delete it', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    const list = await call(ADMIN, 'GET', '/', undefined, { base: '/api/admin/users' })
    expect(list.status).toBe(200)
    expect((list.json as Array<{ id: number }>).map(u => u.id)).not.toContain(uid)
    const ids = await call(ADMIN, 'GET', '/agent-identities', undefined, { base: '/api/admin/users' })
    expect(ids.json.identities).toEqual([expect.objectContaining({ id: uid, agent_slug: 'crew', identity_email: 'ai@example.com' })])
    const del = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users' })
    expect(del.status).toBe(409)
    expect(del.json.code).toBe('agent_identity')
  })

  it('the member picker never offers it', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    const c = await call(OWNER, 'GET', '/agents/crew/members/candidates')
    expect(c.status).toBe(200)
    expect(JSON.stringify(c.json)).not.toContain(`"id":${uid},`)
  })
})

// Review finding F1 (obj 903180): deleting the agent must not strand its identity or its Google sign-in.
describe('deleting an agent takes its identity with it', () => {
  it('no identity user, no stored Google grant, a cleared pointer, and the sign-in is revoked at Google', async () => {
    setFlag('1')
    installTeamAgent('gone')
    try {
      expect((await call(OWNER, 'PUT', '/agents/gone/identity/email', { email: 'gone-ai@example.com' })).status).toBe(200)
      const uid = identityOf('gone').identity_user_id!
      connectGoogleRevocable(uid, 'gone-ai@example.com')
      expect(grantsOf(uid)).toBe(1)

      const del = await call(ADMIN, 'DELETE', '/agents/gone')
      expect(del.status).toBe(200)
      expect(del.json).toMatchObject({ ok: true, slug: 'gone', still_listed: false })

      expect(agentUsers('gone')).toEqual([])
      expect(getDb().prepare('SELECT 1 FROM users WHERE id = ?').get(uid)).toBeUndefined()
      expect(grantsOf(uid)).toBe(0)
      expect(identityOf('gone')).toEqual({ identity_user_id: null, identity_email: null })
      expect(googleCalls).toEqual([REVOKE_ENDPOINT])
      expect(audit('gone')).toContain('identity_changed')
      const last = getDb().prepare("SELECT detail, actor_user_id FROM agent_audit_log WHERE agent_slug = 'gone' AND event = 'identity_changed' ORDER BY id DESC LIMIT 1").get() as { detail: string; actor_user_id: number }
      expect(JSON.parse(last.detail)).toEqual({ step: 'agent_deleted', email: 'gone-ai@example.com', revoked: true })
      expect(last.actor_user_id).toBe(ADMIN)

      // A later agent with the same slug starts with no mailbox.
      installTeamAgent('gone')
      const again = await call(OWNER, 'GET', '/agents/gone/identity')
      expect(again.status).toBe(200)
      expect(again.json.identity_email).toBeNull()
      expect(again.json.google.connected).toBe(false)
    } finally { uninstallAgent('gone') }
  })

  it('an agent with no identity deletes as before: no Google call, no identity audit row', async () => {
    setFlag('1')
    installTeamAgent('plain')
    try {
      const del = await call(ADMIN, 'DELETE', '/agents/plain')
      expect(del.status).toBe(200)
      expect(googleCalls).toEqual([])
      expect(audit('plain')).not.toContain('identity_changed')
    } finally { uninstallAgent('plain') }
  })

  it('switch off: the delete answers exactly as before, creates no user or meta row, and calls nobody', async () => {
    installTeamAgent('offbot')
    getDb().prepare("DELETE FROM agent_chat_bot_meta WHERE slug = 'offbot'").run() // a switch-off install has no meta row
    const usersBefore = (getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n
    try {
      const del = await call(ADMIN, 'DELETE', '/agents/offbot')
      expect(del.status).toBe(200)
      expect(Object.keys(del.json).sort()).toEqual(['cleared', 'high_agency_disabled', 'moved_to', 'ok', 'slug', 'still_listed'])
      expect(del.json).toMatchObject({ ok: true, slug: 'offbot', still_listed: false })
      expect((getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(usersBefore)
      expect(agentUsers('offbot')).toEqual([])
      expect(getDb().prepare("SELECT 1 FROM agent_chat_bot_meta WHERE slug = 'offbot'").get()).toBeUndefined()
      expect(getDb().prepare("SELECT COUNT(*) AS n FROM agent_audit_log WHERE agent_slug = 'offbot'").get()).toEqual({ n: 0 })
      expect(googleCalls).toEqual([])
    } finally { uninstallAgent('offbot') }
  })
})

describe('an identity whose agent is gone', () => {
  it('an admin can delete it: the grant is revoked and dropped, the row goes, the pointer clears', async () => {
    setFlag('1')
    installTeamAgent('stranded')
    try {
      await call(OWNER, 'PUT', '/agents/stranded/identity/email', { email: 'stranded-ai@example.com' })
      const uid = identityOf('stranded').identity_user_id!
      connectGoogleRevocable(uid, 'stranded-ai@example.com')
      // What a delete before the fix left behind: the agent folder is gone, the rows are not.
      uninstallAgent('stranded')
      expect(agentUsers('stranded')).toEqual([{ id: uid }])

      const del = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users' })
      expect(del.status).toBe(200)
      expect(del.json).toEqual({ ok: true })
      expect(agentUsers('stranded')).toEqual([])
      expect(grantsOf(uid)).toBe(0)
      expect(identityOf('stranded').identity_user_id).toBeNull()
      expect(googleCalls).toEqual([REVOKE_ENDPOINT])
    } finally { uninstallAgent('stranded') }
  })

  it('an admin\'s Bearer token is refused (403) and removes nothing; the admin in the browser then cleans up (F2)', async () => {
    setFlag('1')
    installTeamAgent('stranded2')
    try {
      await call(OWNER, 'PUT', '/agents/stranded2/identity/email', { email: 'stranded2-ai@example.com' })
      const uid = identityOf('stranded2').identity_user_id!
      connectGoogleRevocable(uid, 'stranded2-ai@example.com')
      uninstallAgent('stranded2')

      const bearer = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users', bearer: true })
      expect(bearer.status).toBe(403)
      expect(bearer.json).toEqual({ error: 'Only an admin signed in to the app in the browser can do this.', code: 'admin_browser_only' })
      expect(agentUsers('stranded2')).toEqual([{ id: uid }])
      expect(grantsOf(uid)).toBe(1)
      expect(identityOf('stranded2').identity_user_id).toBe(uid)
      expect(googleCalls).toEqual([])

      const cookie = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users' })
      expect(cookie.status).toBe(200)
      expect(cookie.json).toEqual({ ok: true })
      expect(agentUsers('stranded2')).toEqual([])
      expect(grantsOf(uid)).toBe(0)
      expect(googleCalls).toEqual([REVOKE_ENDPOINT])
    } finally { uninstallAgent('stranded2') }
  })

  it('a Bearer call on a live agent\'s identity still answers 409, as before (F2)', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    const del = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users', bearer: true })
    expect(del.status).toBe(409)
    expect(del.json.code).toBe('agent_identity')
    expect(agentUsers('crew')).toEqual([{ id: uid }])
  })

  it('an admin\'s Bearer token still deletes a normal person, switch on or off (F2 leaves it alone)', async () => {
    for (const flag of [null, '1'] as const) {
      setFlag(flag)
      const id = Number(getDb().prepare(`INSERT INTO users (username, password_hash, role, email) VALUES (?, 'x', 'member', NULL)`).run(`temp-${flag ?? 'off'}`).lastInsertRowid)
      const del = await call(ADMIN, 'DELETE', `/${id}`, undefined, { base: '/api/admin/users', bearer: true })
      expect(del.status).toBe(200)
      expect(del.json).toEqual({ ok: true })
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(id)).toEqual({ n: 0 })
    }
    expect(googleCalls).toEqual([])
  })

  it('the identity of a live agent still answers 409 and keeps its grant', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/email', { email: 'ai@example.com' })
    const uid = identityOf('crew').identity_user_id!
    connectGoogleRevocable(uid, 'ai@example.com')
    const del = await call(ADMIN, 'DELETE', `/${uid}`, undefined, { base: '/api/admin/users' })
    expect(del.status).toBe(409)
    expect(del.json.code).toBe('agent_identity')
    expect(agentUsers('crew')).toEqual([{ id: uid }])
    expect(grantsOf(uid)).toBe(1)
    expect(googleCalls).toEqual([])
  })
})
