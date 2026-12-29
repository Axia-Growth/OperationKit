// Changing one thing from the secret access table (obj 902858, L-27 B5 follow-up).
//
// What this file proves, against the real router, the real tool path and a real DB:
//   - the table changes one agent's own entry, the All secrets choice, a confirmed address and
//     the card env entry, each through the save the older editors used (same checks, same logs);
//   - a change for one agent never changes another agent, the Secrets switch or Full access;
//   - only an admin signed in in the browser reaches the route, and a refused call changes nothing;
//   - the table and every answer carry names only.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-matrix-edit-routes'
const TMP_DB = path.join(os.tmpdir(), `cc-secret-matrix-edit-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59963' // a dead port: nothing here may reach a live install
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 5).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
delete process.env.CC_SECRETS_BROKER_POLICY
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-secret-matrix-edit-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_PROVIDER = 'demo'
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { setSecret } = await import('../services/secrets-store.js')
const { resetRateLimits } = await import('../services/file-access.js')
const { setBrokerFetchForTests, setBrokerPolicyEntry } = await import('../services/secrets-broker.js')
const { runChatTool } = await import('../services/agent-chat/tools.js')
const { findAgent } = await import('../services/agent-chat/engine.js')
const { fullAccessActive } = await import('../services/agent-chat/bot-full-access.js')
const { botSecretsSwitch } = await import('../services/agent-chat/bot-secret-access.js')
const { autonomySwitchState } = await import('../services/autonomy-ladder.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const MEMBER = 2
const WS = 'growth'
// Plain words on purpose: a fixture must never look like a real credential.
const VALUES: Record<string, string> = {
  EXA_API_KEY: 'fixture value for the exa entry only',
  HUNTER_API_KEY: 'fixture value for the hunter entry only',
  CF_TOKEN: 'fixture value for the dns entry only',
  PAYMENTS_KEY: 'fixture value for the payments entry only',
  SHARED_API_KEY: 'fixture value for the shared entry only',
}
const HOSTS: Record<string, string> = { EXA_API_KEY: 'api.exa.ai', HUNTER_API_KEY: 'api.hunter.io' }
const noValues = (x: unknown) => { const s = JSON.stringify(x); for (const v of Object.values(VALUES)) expect(s).not.toContain(v) }

let server: http.Server
let baseUrl: string
let agentKey = ''
let sent: string[] = []

function tokenFor(id: number, role: string) {
  return jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
async function call(method: string, p: string, opts: { as?: number; role?: string; body?: unknown; key?: string; bearer?: string; session?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.session) headers['X-CC-Session-Token'] = opts.session
  else if (opts.key) headers.Authorization = `Bearer ${opts.key}`
  else if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  else if (opts.as) headers.Cookie = `token=${tokenFor(opts.as, opts.role ?? 'member')}`
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json, text }
}
const admin = (method: string, p: string, body?: unknown) => call(method, p, { as: ADMIN, role: 'admin', body })

const ctx = (slug: string, workspace = WS): Loose => ({
  userId: ADMIN, username: 'user1', workspace, agent: findAgent(slug)!, kbRoot: os.tmpdir(), connectors: { mail: null, calendar: null },
})
/** One real chat secret call by the agent. ok = it went out; otherwise the refusal text. */
async function use(slug: string, name: string, host: string, method = 'GET', pathName = '/v1/things'): Promise<{ ok: boolean; text: string }> {
  try {
    const out = await runChatTool(ctx(slug), 'secret_http', { method, url: `https://${host}${pathName}`, headers: { Authorization: `Bearer {{secret:${name}}}` } })
    return { ok: true, text: JSON.stringify(out) }
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) }
  }
}
const grantRows = (slug: string) => getDb().prepare('SELECT secret_name, hosts, methods FROM agent_chat_bot_secret_grants WHERE slug = ? ORDER BY secret_name').all(slug) as Loose[]
const switchRows = () => getDb().prepare('SELECT slug, workspace, enabled, updated_by FROM agent_chat_bot_secret_switch ORDER BY slug, workspace').all() as Loose[]
const secretLog = () => getDb().prepare("SELECT scope, key, detail, actor_user_id FROM secret_access_log WHERE action = 'bot_access' AND id > ? ORDER BY id").all(logFrom) as Loose[]
let logFrom = 0
const secretsSwitch = (slug: string, enabled: boolean) => admin('PUT', `/agents/${slug}/secret-access/switch`, { workspace: WS, enabled })
const state = (slug: string) => autonomySwitchState(findAgent(slug)!, WS)

function writeBot(slug: string, name: string, tools: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You help.\ntools: [${tools}]\n`)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  for (const ws of [WS, 'other']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'admin', 'all'), (?, ?, 'admin', 'all'), (?, ?, 'member', 'all')`).run(ADMIN, WS, ADMIN, 'other', MEMBER, WS)
  writeBot('dev', 'Dev', 'list_objectives')
  writeBot('helper', 'Helper', 'list_objectives, secrets')
  for (const n of ['EXA_API_KEY', 'HUNTER_API_KEY', 'CF_TOKEN', 'PAYMENTS_KEY']) setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key: n, value: VALUES[n] })
  setSecret({ scope: { scopeType: 'global' }, key: 'SHARED_API_KEY', value: VALUES.SHARED_API_KEY })
  setBrokerPolicyEntry('CF_TOKEN', { hosts: ['api.cloudflare.com'] })
  setBrokerPolicyEntry('PAYMENTS_KEY', { hosts: ['api.stripe.com'] })
  setBrokerPolicyEntry('SHARED_API_KEY', { hosts: ['api.shared.example'], workspaces: [WS] })
  const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'outside-agent' })
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token
  setBrokerFetchForTests(async url => {
    sent.push(String(url))
    return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setBrokerFetchForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(async () => {
  const db = getDb()
  for (const t of [
    'agent_chat_bot_secret_switch', 'agent_chat_bot_secret_grants', 'agent_chat_bot_secret_all', 'agent_chat_secret_hosts',
    'agent_chat_bot_config', 'agent_chat_bot_access', 'agent_chat_bot_workspaces', 'agent_chat_bot_full_access',
    'agent_chat_high_agency', 'bot_full_auto', 'delegation_grants',
  ]) db.prepare(`DELETE FROM ${t}`).run()
  logFrom = (db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM secret_access_log').get() as { n: number }).n
  resetRateLimits()
  sent = []
  for (const slug of ['dev', 'helper']) expect((await admin('PUT', `/agents/${slug}/workspaces`, { workspaces: [WS] })).status).toBe(200)
})

const table = async (q = '') => (await admin('GET', `/workspaces/${WS}/secret-matrix${q}`)).json.matrix as Loose
const change = (body: Record<string, unknown>) => admin('PUT', `/workspaces/${WS}/secret-matrix`, body)
const allowRows = () => getDb().prepare("SELECT subject_type, subject, key FROM secret_env_allowlist ORDER BY subject, key").all() as Loose[]
const allRows = () => getDb().prepare('SELECT slug, mode FROM agent_chat_bot_secret_all ORDER BY slug').all() as Loose[]
const cell = (m: Loose, slug: string, name: string) => m.agents.find((a: Loose) => a.slug === slug).cells[name]

beforeEach(() => {
  getDb().prepare('DELETE FROM secret_env_allowlist').run()
  getDb().prepare("DELETE FROM settings WHERE key = 'secrets_session_env_mode'").run()
})

describe('one agent, one name: the agent\'s own entry', () => {
  it('adds, changes and removes one entry and leaves every other entry exactly as stored', async () => {
    // An older entry with its own methods, saved by the agent drawer.
    expect((await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants: [{ name: 'HUNTER_API_KEY', hosts: [HOSTS.HUNTER_API_KEY], methods: ['GET', 'POST'] }], all_secrets: { enabled: false } })).status).toBe(200)
    const before = grantRows('dev')
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)

    const add = await change({ slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'read' } })
    expect(add.status).toBe(200)
    expect(add.json.change.saved).toMatchObject({ added: ['EXA_API_KEY'], changed: [], removed: [] })
    expect(cell(add.json.matrix, 'dev', 'EXA_API_KEY')).toMatchObject({ usable: true, grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'read' } })
    expect(cell(add.json.matrix, 'dev', 'HUNTER_API_KEY').grant).toEqual({ hosts: [HOSTS.HUNTER_API_KEY], mode: 'custom' })
    expect(grantRows('dev').find(r => r.secret_name === 'HUNTER_API_KEY')).toEqual(before[0])
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY, 'POST')).ok).toBe(false) // read only

    const write = await change({ slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'write' } })
    expect(write.json.change.saved.changed).toEqual(['EXA_API_KEY'])
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY, 'POST')).ok).toBe(true)
    // "custom" keeps the stored methods of an existing entry and is refused for a new one.
    expect((await change({ slug: 'dev', name: 'HUNTER_API_KEY', grant: { hosts: [HOSTS.HUNTER_API_KEY], mode: 'custom' } })).json.change.saved).toMatchObject({ added: [], changed: [], removed: [] })
    expect((await change({ slug: 'dev', name: 'CF_TOKEN', grant: { hosts: ['api.cloudflare.com'], mode: 'custom' } })).status).toBe(400)

    const remove = await change({ slug: 'dev', name: 'EXA_API_KEY', grant: null })
    expect(remove.json.change.saved.removed).toEqual(['EXA_API_KEY'])
    expect(grantRows('dev')).toEqual(before)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)

    // Every change is in the secret access log, by name.
    const log = secretLog().filter(l => l.key === 'EXA_API_KEY').map(l => l.detail)
    expect(log.some(d => /granted/.test(d))).toBe(true)
    expect(log.some(d => /changed/.test(d))).toBe(true)
    expect(log.some(d => /removed/.test(d))).toBe(true)
    for (const r of [add, write, remove]) noValues(r.json)
  })

  it('an address is the admin\'s own: none, a wildcard, an IP or an unknown name is refused and nothing is written', async () => {
    for (const body of [
      { slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [], mode: 'read' } },
      { slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: ['*.exa.ai'], mode: 'read' } },
      { slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: ['10.0.0.1'], mode: 'read' } },
      { slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'everything' } },
      { slug: 'dev', name: 'NOT_A_SAVED_NAME', grant: { hosts: ['api.example.com'], mode: 'read' } },
      { slug: 'dev', name: 'EXA_API_KEY' },
      { slug: 'dev' },
    ]) {
      const r = await change(body)
      expect(r.status, JSON.stringify(body)).toBe(400)
    }
    expect((await change({ slug: 'ghost', name: 'EXA_API_KEY', grant: null })).status).toBe(404)
    expect((await admin('PUT', '/workspaces/nowhere/secret-matrix', { slug: 'dev', name: 'EXA_API_KEY', grant: null })).status).toBe(404)
    // dev is not in the workspace "other".
    expect((await admin('PUT', '/workspaces/other/secret-matrix', { slug: 'dev', all_secrets: { enabled: true, mode: 'write' } })).status).toBe(400)
    expect(grantRows('dev')).toEqual([])
    expect(allRows()).toEqual([])
    expect(secretLog()).toEqual([])
  })
})

describe('a change in the table never widens anything else', () => {
  it('a change for one agent leaves the other agent, the Secrets switch and Full access as they were', async () => {
    await admin('PUT', '/agents/helper/secret-access', { workspace: WS, grants: [], all_secrets: { enabled: false } })
    await secretsSwitch('dev', false)
    const helperBefore = (await table()).agents.find((a: Loose) => a.slug === 'helper')
    const stateBefore = state('dev')

    expect((await change({ slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'write' } })).status).toBe(200)
    expect((await change({ slug: 'dev', all_secrets: { enabled: true, mode: 'write' } })).status).toBe(200)

    // The Secrets switch an admin set to off stays off: the entry is kept, and no call goes out.
    expect(botSecretsSwitch('dev', WS).enabled).toBe(false)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)
    expect(sent).toEqual([])
    expect(switchRows()).toEqual([{ slug: 'dev', workspace: WS, enabled: 0, updated_by: 'user1' }])
    // Full access and the ladder switches did not move.
    expect(state('dev')).toEqual(stateBefore)
    expect(fullAccessActive('dev', WS)).toBe(false)
    // The other agent is byte for byte the same.
    expect((await table()).agents.find((a: Loose) => a.slug === 'helper')).toEqual(helperBefore)
    expect(grantRows('helper')).toEqual([])
    expect((await use('helper', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)
  })

  it('the address rule is the one the drawer already had: a first address for a name serves agents with All secrets, and only them', async () => {
    // helper has All secrets by default; dev is given the first address for HUNTER_API_KEY from the table.
    const viaTable = await change({ slug: 'dev', name: 'HUNTER_API_KEY', grant: { hosts: [HOSTS.HUNTER_API_KEY], mode: 'read' } })
    const afterTable = cell(viaTable.json.matrix, 'helper', 'HUNTER_API_KEY')
    await change({ slug: 'dev', name: 'HUNTER_API_KEY', grant: null })
    // The same change through the older drawer route gives the same answer: the table added no rule.
    await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants: [{ name: 'HUNTER_API_KEY', hosts: [HOSTS.HUNTER_API_KEY] }] })
    expect(cell(await table(), 'helper', 'HUNTER_API_KEY')).toEqual(afterTable)
    // An agent whose All secrets choice is off gets nothing from another agent's entry.
    await change({ slug: 'helper', all_secrets: { enabled: false, mode: 'read' } })
    expect(cell(await table(), 'helper', 'HUNTER_API_KEY').usable).toBe(false)
  })

  it('changing one entry does not touch the All secrets choice, and the reverse', async () => {
    await change({ slug: 'dev', all_secrets: { enabled: false, mode: 'read' } })
    expect(allRows()).toEqual([{ slug: 'dev', mode: 'off' }])
    await change({ slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'read' } })
    expect(allRows()).toEqual([{ slug: 'dev', mode: 'off' }])
    expect((await use('dev', 'HUNTER_API_KEY', HOSTS.HUNTER_API_KEY)).ok).toBe(false)
    const on = await change({ slug: 'dev', all_secrets: { enabled: true, mode: 'read' } })
    expect(on.json.change.saved.all_secrets).toBe('on_read')
    expect(grantRows('dev').map(r => r.secret_name)).toEqual(['EXA_API_KEY'])
    // All secrets covers Workspace names only, never a Shared one the workspace was not given.
    expect(cell(on.json.matrix, 'dev', 'EXA_API_KEY').usable).toBe(true)
  })

  it('a confirmed address is saved only when the admin sends it, for a Workspace name only', async () => {
    expect((await table()).secrets.find((s: Loose) => s.name === 'HUNTER_API_KEY').confirmed_hosts).toEqual([])
    const r = await change({ slug: 'dev', name: 'HUNTER_API_KEY', confirm_hosts: [HOSTS.HUNTER_API_KEY] })
    expect(r.status).toBe(200)
    expect(r.json.change.saved.hosts_confirmed).toEqual(['HUNTER_API_KEY'])
    expect(r.json.matrix.secrets.find((s: Loose) => s.name === 'HUNTER_API_KEY').confirmed_hosts).toEqual([HOSTS.HUNTER_API_KEY])
    expect((await change({ slug: 'dev', name: 'SHARED_API_KEY', confirm_hosts: ['api.shared.example'] })).status).toBe(400)
    expect((await change({ slug: 'dev', name: 'HUNTER_API_KEY', confirm_hosts: [] })).json.change.saved.hosts_cleared).toEqual(['HUNTER_API_KEY'])
  })
})

describe('whether a card the agent works may hold a name', () => {
  it('adds and removes this agent\'s own entry on the agent env list, logged, and never the every agent entry', async () => {
    const { setSessionEnvMode, addAllowlistEntry } = await import('../services/secret-env-policy.js')
    setSessionEnvMode('enforce', ADMIN)
    expect(cell(await table(), 'dev', 'EXA_API_KEY')).toMatchObject({ card_env: false, card_env_entry: null })

    const on = await change({ slug: 'dev', name: 'EXA_API_KEY', card_env: true })
    expect(on.status).toBe(200)
    expect(on.json.change).toMatchObject({ card_env: 'added', saved: null })
    expect(cell(on.json.matrix, 'dev', 'EXA_API_KEY')).toMatchObject({ card_env: true, card_env_entry: 'agent' })
    expect(cell(on.json.matrix, 'helper', 'EXA_API_KEY')).toMatchObject({ card_env: false, card_env_entry: null })
    expect(allowRows()).toEqual([{ subject_type: 'agent', subject: 'dev', key: 'EXA_API_KEY' }])
    // Saying it twice changes nothing.
    expect((await change({ slug: 'dev', name: 'EXA_API_KEY', card_env: true })).json.change.card_env).toBeNull()
    // The card env entry is its own thing: it gives no chat entry.
    expect(grantRows('dev')).toEqual([])

    const off = await change({ slug: 'dev', name: 'EXA_API_KEY', card_env: false })
    expect(off.json.change.card_env).toBe('removed')
    expect(allowRows()).toEqual([])
    const log = getDb().prepare("SELECT key, detail FROM secret_access_log WHERE action = 'env_policy' AND id > ? ORDER BY id").all(logFrom) as Loose[]
    expect(log.filter(l => l.key === 'EXA_API_KEY').map(l => l.detail)).toEqual(['allow:agent:dev', 'disallow:agent:dev'])

    // A name allowed for every agent cannot be taken from one agent here; nothing is removed.
    addAllowlistEntry('agent', '*', 'HUNTER_API_KEY', ADMIN)
    expect(cell(await table(), 'dev', 'HUNTER_API_KEY')).toMatchObject({ card_env: true, card_env_entry: 'all' })
    const refused = await change({ slug: 'dev', name: 'HUNTER_API_KEY', card_env: false })
    expect(refused.status).toBe(409)
    expect(allowRows()).toEqual([{ subject_type: 'agent', subject: '*', key: 'HUNTER_API_KEY' }])
    expect((await change({ slug: 'dev', name: 'HUNTER_API_KEY', card_env: 'yes' })).status).toBe(400)
  })
})

describe('only an admin signed in in the browser', () => {
  it('a member, an agent key, an admin Bearer token and a card session are refused, and nothing changes', async () => {
    const db = getDb()
    const cardId = Number(db.prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, updated_at)
       VALUES ('wake', 'd', ?, 'working', 'task', 'general', ?, ?, 'dev', datetime('now'))`,
    ).run(WS, ADMIN, ADMIN).lastInsertRowid)
    const session = mintSessionToken({ objectiveId: cardId, workspace: WS, actingUserId: ADMIN })
    const p = `/workspaces/${WS}/secret-matrix`
    const routes: Array<[string, string, unknown?]> = [
      ['GET', `${p}?agent=dev`],
      ['PUT', p, { slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'write' } }],
      ['PUT', p, { slug: 'dev', all_secrets: { enabled: true, mode: 'write' } }],
      ['PUT', p, { slug: 'dev', name: 'EXA_API_KEY', confirm_hosts: [HOSTS.EXA_API_KEY] }],
      ['PUT', p, { slug: 'dev', name: 'EXA_API_KEY', card_env: true }],
    ]
    for (const [method, route, body] of routes) {
      const who = {
        member: await call(method, route, { as: MEMBER, role: 'member', body }),
        agent_key: await call(method, route, { key: agentKey, body }),
        bearer: await call(method, route, { bearer: tokenFor(ADMIN, 'admin'), body }),
        card_session: await call(method, route, { session, body }),
      }
      for (const [name, r] of Object.entries(who)) {
        expect([401, 403], `${method} ${route} as ${name}: ${r.status}`).toContain(r.status)
        noValues(r.json)
        expect(JSON.stringify(r.json)).not.toContain('EXA_API_KEY')
      }
      expect(who.member.status).toBe(403)
      expect(who.agent_key.status).toBe(403)
      expect(who.bearer.status).toBe(403)
    }
    expect(grantRows('dev')).toEqual([])
    expect(allRows()).toEqual([])
    expect(allowRows()).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_chat_secret_hosts').get()).toEqual({ n: 0 })
    expect(secretLog()).toEqual([])
  })
})

describe('names only', () => {
  it('the table, one agent\'s view of it and every change answer carry no value, length or hint of one', async () => {
    const one = await admin('GET', `/workspaces/${WS}/secret-matrix?agent=dev`)
    expect(one.status).toBe(200)
    expect(one.json.matrix.agents.map((a: Loose) => a.slug)).toEqual(['dev'])
    expect(one.json.matrix.agent_workspaces).toEqual([WS])
    expect((await admin('GET', `/workspaces/${WS}/secret-matrix?agent=ghost`)).status).toBe(404)
    const all = await admin('GET', `/workspaces/${WS}/secret-matrix`)
    const saved = await change({ slug: 'dev', name: 'EXA_API_KEY', grant: { hosts: [HOSTS.EXA_API_KEY], mode: 'read' } })
    for (const r of [one, all, saved]) {
      noValues(r.json)
      expect(r.text).not.toMatch(/fixture value/)
      for (const s of r.json.matrix.secrets) expect(Object.keys(s).sort()).toEqual(['confirmed_hosts', 'known_hosts', 'name', 'needs_host', 'scope'])
      for (const a of r.json.matrix.agents) for (const c of Object.values(a.cells) as Loose[]) {
        expect(Object.keys(c).sort()).toEqual(['card_env', 'card_env_entry', 'detail', 'grant', 'reason', 'usable', 'via'])
      }
    }
  })
})
