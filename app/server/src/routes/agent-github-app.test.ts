/**
 * Multiplayer agents phase 8, option B (obj 903028, spec §9.2 B): a Team agent's
 * own GitHub App, made with the manifest flow.
 *
 *   - switch off / Private agent / below manager / a Bearer token: refused, nothing stored;
 *   - the manifest points GitHub back at this install's public URL, no live webhook;
 *   - the code is exchanged only with a state signed for THIS person and agent;
 *   - the private key is stored encrypted and never returned;
 *   - an installation is accepted only when GitHub says it is this app's;
 *   - the return hop (no session cookie) stores nothing and only forwards.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import crypto from 'crypto'

process.env.JWT_SECRET = 'test-secret-agent-github-app'
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-agent-github-app-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59952'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-github-app-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.CC_PUBLIC_URL = 'https://ok.example.com'
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { default: adminUsersRouter } = await import('./admin-users.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { __setFetchForTests } = await import('../services/user-github-tokens.js')
const { default: returnRouter } = await import('./agent-github-app-return.js')
const { signAppState, mintAgentInstallationToken } = await import('../services/agent-chat/agent-github-app.js')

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
  app.use('/api/agent-github-app', returnRouter)
  // The app's own answer for an unknown route, so a switched-off route can be compared with it.
  app.use((_req, res) => { res.status(404).json({ error: 'Not found' }) })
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

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const APP_ID = 777
let installAppId = APP_ID
let conversionStatus = 200
const calls: string[] = []

/** The app JWT the server signed: RS256 with the app's key, iss = app id. */
function appAuthOk(init?: RequestInit): boolean {
  const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace('Bearer ', '')
  try {
    const p = jwt.verify(auth, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { algorithms: ['RS256'] }) as { iss?: string }
    return p.iss === String(APP_ID)
  } catch { return false }
}

beforeEach(() => {
  installAppId = APP_ID
  conversionStatus = 200
  calls.length = 0
  __setFetchForTests(async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/app-manifests/good-code/conversions')) {
      return conversionStatus === 200
        ? json({ id: APP_ID, slug: 'example-crew', pem: PEM, html_url: 'https://github.com/apps/example-crew' })
        : json({ message: 'Not Found' }, conversionStatus)
    }
    if (url.includes('/users/example-crew%5Bbot%5D')) return json({ id: 555 })
    if (url.endsWith('/app/installations/123')) return appAuthOk(init) ? json({ id: 123, app_id: installAppId }) : json({}, 401)
    if (url.endsWith('/app/installations/123/access_tokens')) return appAuthOk(init) ? json({ token: 'ghs_INSTALLATIONTOKEN' }) : json({}, 401)
    if (url.includes('/installation/repositories')) {
      const ok = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '') === 'Bearer ghs_INSTALLATIONTOKEN'
      return ok ? json({ repositories: [{ full_name: 'your-org/site' }] }) : json({}, 401)
    }
    return json({}, 404)
  })
})

const appRows = () => getDb().prepare("SELECT user_id, token_encrypted, token_type, app_id, installation_id, github_login, github_email FROM user_github_tokens").all() as Loose[]

async function makeApp(): Promise<string> {
  const start = await call(OWNER, 'POST', '/agents/crew/identity/github/app', { org: 'your-org' })
  expect(start.status).toBe(200)
  const state = new URL(start.json.post_url).searchParams.get('state')!
  const r = await call(OWNER, 'POST', '/agents/crew/identity/github/app/created', { code: 'good-code', state })
  expect(r.status).toBe(200)
  return r.json.install_url as string
}

describe('phase 8 option B: a Team agent\'s GitHub App', () => {
  it('switch off: 409; a Private agent is refused; nothing stored', async () => {
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app', { org: 'your-org' })).status).toBe(409)
    setFlag('1')
    expect((await call(OWNER, 'POST', '/agents/mine/identity/github/app', { org: 'your-org' })).status).toBe(400)
    expect(appRows()).toEqual([])
    expect(calls).toEqual([])
  })

  it('a member is 404 and a bearer token 403', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'POST', '/agents/crew/identity/github/app', { org: 'your-org' })).status).toBe(404)
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app', { org: 'your-org' }, { bearer: true })).status).toBe(403)
  })

  it('the manifest sends GitHub back to this install, with no live webhook and only repo permissions', async () => {
    setFlag('1')
    const r = await call(MANAGER, 'POST', '/agents/crew/identity/github/app', { org: 'your-org' })
    expect(r.status).toBe(200)
    expect(r.json.post_url).toMatch(/^https:\/\/github\.com\/organizations\/your-org\/settings\/apps\/new\?state=/)
    expect(r.json.manifest).toMatchObject({
      name: 'your-org-crew',
      redirect_url: 'https://ok.example.com/api/agent-github-app/created',
      setup_url: 'https://ok.example.com/api/agent-github-app/installed',
      public: false,
      hook_attributes: { active: false },
      default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read' },
    })
    expect((await call(MANAGER, 'POST', '/agents/crew/identity/github/app', { org: '../x' })).status).toBe(400)
  })

  it('a code with another person\'s or a forged state is refused and nothing is stored', async () => {
    setFlag('1')
    const theirs = signAppState('crew', MANAGER, 'your-org')
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app/created', { code: 'good-code', state: theirs })).status).toBe(400)
    const forged = jwt.sign({ slug: 'crew', uid: OWNER, org: 'x', n: '1' }, 'not-the-secret', { audience: 'cc-agent-github-app' })
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app/created', { code: 'good-code', state: forged })).status).toBe(400)
    const otherAgent = signAppState('other', OWNER, 'your-org')
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app/created', { code: 'good-code', state: otherAgent })).status).toBe(400)
    expect(appRows()).toEqual([])
    expect(calls).toEqual([])
  })

  it('a code GitHub refuses stores nothing and is audited', async () => {
    setFlag('1')
    conversionStatus = 404
    const state = signAppState('crew', OWNER, 'your-org')
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app/created', { code: 'good-code', state })).status).toBe(502)
    expect(appRows()).toEqual([])
    expect(audit('crew')).toContain('identity_failed')
  })

  it('making the app stores the key encrypted for the identity user, never returns it, and gives the install page', async () => {
    setFlag('1')
    const install = await makeApp()
    expect(install).toMatch(/^https:\/\/github\.com\/apps\/example-crew\/installations\/new\?state=/)
    const rows = appRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ token_type: 'app', app_id: String(APP_ID), installation_id: null, github_login: 'example-crew[bot]', github_email: '555+example-crew[bot]@users.noreply.github.com' })
    expect(rows[0].user_id).toBe(identityOf('crew').identity_user_id)
    expect(rows[0].token_encrypted).not.toContain('PRIVATE KEY')
    const status = await call(OWNER, 'GET', '/agents/crew/identity')
    expect(status.json.github).toMatchObject({ connected: true, kind: 'app', app_id: String(APP_ID), installed: false })
    expect(JSON.stringify(status.json)).not.toContain('PRIVATE KEY')
    expect(audit('crew')).toContain('identity_connected')
  })

  it('an installation is accepted only when it is this app\'s; then checks and the installation token work', async () => {
    setFlag('1')
    await makeApp()
    const state = signAppState('crew', OWNER, 'your-org')
    installAppId = 999
    expect((await call(OWNER, 'POST', '/agents/crew/identity/github/app/installed', { installation_id: '123', state })).status).toBe(400)
    expect(appRows()[0].installation_id).toBeNull()
    installAppId = APP_ID
    const ok = await call(OWNER, 'POST', '/agents/crew/identity/github/app/installed', { installation_id: '123', state })
    expect(ok.status).toBe(200)
    expect(ok.json.github.installed).toBe(true)
    const check = await call(OWNER, 'POST', '/agents/crew/identity/github/check', {})
    expect(check.json.github.repos).toEqual(['your-org/site'])
    expect(Object.fromEntries((check.json.github.checks as Array<{ key: string; ok: boolean }>).map(c => [c.key, c.ok]))).toMatchObject({ github_login: true, github_repos: true })
    expect(JSON.stringify(check.json)).not.toContain('ghs_INSTALLATIONTOKEN')
    expect(await mintAgentInstallationToken('crew')).toBe('ghs_INSTALLATIONTOKEN')
    setFlag('0')
    expect(await mintAgentInstallationToken('crew')).toBeNull()
  })

  it('the return hop stores nothing and forwards to the agent\'s Identity tab; a bad state goes to the chat list', async () => {
    setFlag('1')
    const state = signAppState('crew', OWNER, 'your-org')
    const r = await fetch(`${baseUrl}/api/agent-github-app/created?code=good-code&state=${encodeURIComponent(state)}`, { redirect: 'manual' })
    expect(r.status).toBe(302)
    const to = new URL(r.headers.get('location')!, 'https://ok.example.com')
    expect(to.pathname).toBe('/chat/crew')
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ view: 'setup', section: 'identity', gh_app_code: 'good-code', gh_app_state: state })
    const bad = await fetch(`${baseUrl}/api/agent-github-app/installed?installation_id=1&state=nope`, { redirect: 'manual' })
    expect(bad.headers.get('location')).toBe('/chat?github_app=expired')
    expect(appRows()).toEqual([])
    expect(calls).toEqual([])
  })

  // obj 903324 (review F2): with the switch off the public return routes do not exist.
  it('switch off: the return hop is the same 404 as an unknown route; switch on: it forwards again', async () => {
    const state = signAppState('crew', OWNER, 'your-org')
    const paths = [
      `/api/agent-github-app/created?code=good-code&state=${encodeURIComponent(state)}`,
      '/api/agent-github-app/installed?installation_id=1&state=nope',
    ]
    const answer = async (p: string) => {
      const r = await fetch(`${baseUrl}${p}`, { redirect: 'manual' })
      return { status: r.status, location: r.headers.get('location'), body: await r.text() }
    }
    for (const flag of [null, '0']) {
      setFlag(flag)
      const unknown = await answer('/api/no-such-route-anywhere')
      expect(unknown).toMatchObject({ status: 404, location: null })
      for (const p of paths) expect(await answer(p)).toEqual(unknown)
    }
    setFlag('1')
    const on = await Promise.all(paths.map(answer))
    expect(on.map(r => r.status)).toEqual([302, 302])
    expect(on[0].location).toContain('/chat/crew?')
    expect(on[1].location).toBe('/chat?github_app=expired')
    expect(appRows()).toEqual([])
    expect(calls).toEqual([])
  })

  // obj 903324 (review F1): removing the identity takes the app key out too.
  it('remove identity forgets the app key', async () => {
    setFlag('1')
    await makeApp()
    expect(appRows()).toHaveLength(1)
    const r = await call(OWNER, 'DELETE', '/agents/crew/identity')
    expect(r.status).toBe(200)
    expect(r.json.github).toMatchObject({ connected: false, kind: null, app_id: null })
    expect(appRows()).toEqual([])
  })

  it('remove forgets the app', async () => {
    setFlag('1')
    await makeApp()
    const r = await call(OWNER, 'DELETE', '/agents/crew/identity/github')
    expect(r.status).toBe(200)
    expect(r.json.github.connected).toBe(false)
    expect(appRows()).toEqual([])
  })
})
