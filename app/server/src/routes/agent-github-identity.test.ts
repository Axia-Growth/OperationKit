/**
 * Multiplayer agents phase 8 (obj 903028, spec §9.2 A): a Team agent's own GitHub
 * machine account.
 *
 *   - switch off / Private agent: nothing stored;
 *   - only a manager (or owner / admin) in the browser may paste the token;
 *   - a token for another login than the one expected, a person's own GitHub
 *     account, or another agent's is refused and nothing is stored;
 *   - responses carry the login and last 4, never the token;
 *   - live checks: login, repos reached (names), token expiry;
 *   - remove forgets it; a person's own token is never touched.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-github'
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-agent-github-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59951'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-github-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { default: adminUsersRouter } = await import('./admin-users.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { __setFetchForTests } = await import('../services/user-github-tokens.js')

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
  db.prepare(`DELETE FROM user_github_tokens`).run()
  db.prepare(`DELETE FROM users WHERE kind = 'agent'`).run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('other', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, ?)`)
  add.run('crew', MEMBER, 'member'); add.run('crew', MANAGER, 'manager')
  db.prepare('DELETE FROM agent_audit_log').run()
}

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
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => { setFlag(null); reset() })

const AGENT_TOKEN = 'github_pat_AGENTMACHINEACCOUNT000000000000000000000001'
const PERSON_TOKEN = 'github_pat_PERSONOWNTOKEN00000000000000000000000000002'
const users: Record<string, { login: string; id: number }> = {
  [AGENT_TOKEN]: { login: 'example-ai-bot', id: 9001 },
  [PERSON_TOKEN]: { login: 'teammate-jess', id: 42 },
}
let repoStatus = 200
let expiry: string | null = '2099-01-01 00:00:00 UTC'

beforeEach(() => {
  repoStatus = 200
  expiry = '2099-01-01 00:00:00 UTC'
  __setFetchForTests(async (url, init) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace('Bearer ', '')
    const who = users[auth]
    if (!who) return new Response('{}', { status: 401 })
    if (url.endsWith('/user')) {
      const h: Record<string, string> = { 'content-type': 'application/json' }
      if (expiry) h['github-authentication-token-expiration'] = expiry
      return new Response(JSON.stringify({ login: who.login, id: who.id }), { status: 200, headers: h })
    }
    if (url.endsWith('/user/emails')) return new Response('[]', { status: 403 })
    if (url.includes('/user/repos')) {
      return new Response(JSON.stringify(repoStatus === 200 ? [{ full_name: 'your-org/site' }, { full_name: 'your-org/tools' }] : {}), { status: repoStatus })
    }
    return new Response('{}', { status: 404 })
  })
})

const tokens = () => getDb().prepare('SELECT user_id, github_login, token_encrypted FROM user_github_tokens ORDER BY user_id').all() as Array<{ user_id: number; github_login: string; token_encrypted: string }>

describe('phase 8: a Team agent\'s GitHub machine account', () => {
  it('switch off: 409, nothing stored; a Private agent is refused', async () => {
    const r = await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    expect(r.status).toBe(409)
    expect(tokens()).toEqual([])
    setFlag('1')
    const p = await call(OWNER, 'PUT', '/agents/mine/identity/github', { token: AGENT_TOKEN })
    expect(p.status).toBe(400)
    expect(p.json.code).toBe('not_team')
    expect(tokens()).toEqual([])
  })

  it('a member is 404, a bearer token 403, nothing stored', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })).status).toBe(404)
    expect((await call(STRANGER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })).status).toBe(404)
    expect((await call(MANAGER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN }, { bearer: true })).status).toBe(403)
    expect(tokens()).toEqual([])
  })

  it('a manager saves it for the identity user; the response has the login and last 4 only', async () => {
    setFlag('1')
    const r = await call(MANAGER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN, expected_login: '@example-ai-bot' })
    expect(r.status).toBe(200)
    expect(r.json.github).toMatchObject({ connected: true, login: 'example-ai-bot', email: '9001+example-ai-bot@users.noreply.github.com', last4: '0001' })
    expect(JSON.stringify(r.json)).not.toContain(AGENT_TOKEN)
    const uid = identityOf('crew').identity_user_id
    expect(getDb().prepare('SELECT kind FROM users WHERE id = ?').get(uid)).toEqual({ kind: 'agent' })
    const rows = tokens()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ user_id: uid, github_login: 'example-ai-bot' })
    expect(rows[0].token_encrypted).not.toContain(AGENT_TOKEN)
    expect(audit('crew')).toContain('identity_connected')
    const g = await call(OWNER, 'GET', '/agents/crew/identity')
    expect(g.json.github.login).toBe('example-ai-bot')
  })

  it('refuses a token for another login, a person\'s own account and another agent\'s', async () => {
    setFlag('1')
    const wrong = await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: PERSON_TOKEN, expected_login: 'example-ai-bot' })
    expect(wrong.status).toBe(400)
    expect(wrong.json.code).toBe('wrong_account')
    expect(audit('crew')).toContain('identity_failed')
    // The teammate's own token, linked to the teammate: never the agent's.
    getDb().prepare(
      `INSERT INTO user_github_tokens (user_id, token_encrypted, token_last4, github_login, github_email) VALUES (?, 'x', '0002', 'teammate-jess', 'j@example.com')`,
    ).run(MEMBER)
    const person = await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: PERSON_TOKEN })
    expect(person.json.code).toBe('login_is_a_person')
    expect((await call(OWNER, 'PUT', '/agents/other/identity/github', { token: AGENT_TOKEN })).status).toBe(200)
    const twice = await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    expect(twice.json.code).toBe('login_used_by_agent')
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER, identityOf('other').identity_user_id])
  })

  it('a bad token is refused with GitHub\'s reason', async () => {
    setFlag('1')
    const r = await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: 'github_pat_nope' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('github_rejected')
    expect(tokens()).toEqual([])
  })

  it('checks: login, repos it reaches, expiry; an expiring token and a refused repo list are red', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    const ok = await call(OWNER, 'POST', '/agents/crew/identity/github/check', {})
    expect(ok.status).toBe(200)
    expect(ok.json.github.repos).toEqual(['your-org/site', 'your-org/tools'])
    const by = Object.fromEntries((ok.json.github.checks as Array<{ key: string; ok: boolean }>).map(c => [c.key, c.ok]))
    expect(by).toEqual({ github: true, github_login: true, github_expiry: true, github_repos: true })
    expiry = new Date(Date.now() + 3 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    repoStatus = 403
    const bad = await call(OWNER, 'POST', '/agents/crew/identity/github/check', {})
    const by2 = Object.fromEntries((bad.json.github.checks as Array<{ key: string; ok: boolean }>).map(c => [c.key, c.ok]))
    expect(by2).toMatchObject({ github_login: true, github_expiry: false, github_repos: false })
    expect(JSON.stringify(bad.json)).not.toContain(AGENT_TOKEN)
  })

  it('remove forgets the agent\'s token and leaves a person\'s own alone', async () => {
    setFlag('1')
    getDb().prepare(
      `INSERT INTO user_github_tokens (user_id, token_encrypted, token_last4, github_login, github_email) VALUES (?, 'x', '0002', 'teammate-jess', 'j@example.com')`,
    ).run(MEMBER)
    await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    const r = await call(OWNER, 'DELETE', '/agents/crew/identity/github')
    expect(r.status).toBe(200)
    expect(r.json.github.connected).toBe(false)
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER])
    expect((await call(MEMBER, 'DELETE', '/agents/crew/identity/github')).status).toBe(404)
  })

  // obj 903324 (review F1): a stored GitHub credential can always be taken out again.
  it('remove identity also deletes the GitHub token; member, outsider and bearer callers are still refused', async () => {
    setFlag('1')
    getDb().prepare(
      `INSERT INTO user_github_tokens (user_id, token_encrypted, token_last4, github_login, github_email) VALUES (?, 'x', '0002', 'teammate-jess', 'j@example.com')`,
    ).run(MEMBER)
    await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    const uid = identityOf('crew').identity_user_id
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER, uid])
    // Refused exactly as before, and nothing is removed by a refused call.
    expect((await call(MEMBER, 'DELETE', '/agents/crew/identity')).status).toBe(404)
    expect((await call(STRANGER, 'DELETE', '/agents/crew/identity')).status).toBe(404)
    const bearer = await call(MANAGER, 'DELETE', '/agents/crew/identity', undefined, { bearer: true })
    expect(bearer.status).toBe(403)
    expect(bearer.json.code).toBe('browser_only')
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER, uid])
    const r = await call(MANAGER, 'DELETE', '/agents/crew/identity')
    expect(r.status).toBe(200)
    expect(r.json.github).toMatchObject({ connected: false, login: null, last4: null })
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER])
    const rows = getDb().prepare("SELECT detail AS detail_json FROM agent_audit_log WHERE agent_slug = 'crew' ORDER BY id").all() as Array<{ detail_json: string | null }>
    const removed = rows.map(x => JSON.parse(x.detail_json ?? '{}')).find(d => d.step === 'removed')
    expect(removed).toMatchObject({ github_removed: true, github_login: 'example-ai-bot' })
    expect(JSON.stringify(rows)).not.toContain(AGENT_TOKEN)
    // Nothing left to remove: says so, and still leaves the person's own token alone.
    const again = await call(MANAGER, 'DELETE', '/agents/crew/identity')
    expect(again.status).toBe(200)
    const last = JSON.parse((getDb().prepare("SELECT detail AS detail_json FROM agent_audit_log WHERE agent_slug = 'crew' ORDER BY id DESC LIMIT 1").get() as { detail_json: string }).detail_json)
    expect(last).toMatchObject({ step: 'removed', github_removed: false })
    expect(tokens().map(t => t.user_id)).toEqual([MEMBER])
  })

  it('a Team agent made Private can still remove its GitHub identity; member, outsider and bearer callers are still refused', async () => {
    setFlag('1')
    await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    const uid = identityOf('crew').identity_user_id
    getDb().prepare("UPDATE agent_chat_bot_meta SET visibility = 'private' WHERE slug = 'crew'").run()
    // A Private agent still cannot be given a GitHub identity.
    expect((await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })).json.code).toBe('not_team')
    expect((await call(MEMBER, 'DELETE', '/agents/crew/identity/github')).status).toBe(404)
    expect((await call(STRANGER, 'DELETE', '/agents/crew/identity/github')).status).toBe(404)
    const bearer = await call(OWNER, 'DELETE', '/agents/crew/identity/github', undefined, { bearer: true })
    expect(bearer.status).toBe(403)
    expect(bearer.json.code).toBe('browser_only')
    expect(tokens().map(t => t.user_id)).toEqual([uid])
    const r = await call(OWNER, 'DELETE', '/agents/crew/identity/github')
    expect(r.status).toBe(200)
    expect(r.json.github.connected).toBe(false)
    expect(tokens()).toEqual([])
    // Switch off: the route refuses as before and removes nothing.
    getDb().prepare("UPDATE agent_chat_bot_meta SET visibility = 'team' WHERE slug = 'crew'").run()
    await call(OWNER, 'PUT', '/agents/crew/identity/github', { token: AGENT_TOKEN })
    setFlag(null)
    expect((await call(OWNER, 'DELETE', '/agents/crew/identity/github')).status).toBe(409)
    expect(tokens()).toHaveLength(1)
  })
})
