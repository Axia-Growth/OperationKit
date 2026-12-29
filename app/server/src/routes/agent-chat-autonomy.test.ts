// The Autonomy Ladder, the secret access switch and the secret access table (obj 902855, L-27 B5).
//
// What this file proves, each against the real router, the real tool path and a real DB:
//   - Full access on no longer strips a secret grant, and Full access on never grants secrets;
//   - the one-time carry-over keeps every Full access bot at "no secrets" and widens nobody;
//   - each ladder level sets exactly its four switches through their own service functions,
//     and never touches secret access, billing or a deploy approval;
//   - only an admin signed in in the browser reaches any of the four routes;
//   - the table carries names only.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-autonomy-ladder-routes'
const TMP_DB = path.join(os.tmpdir(), `cc-autonomy-ladder-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59962' // a dead port: nothing here may reach a live install
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 5).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
delete process.env.CC_SECRETS_BROKER_POLICY
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-autonomy-ladder-agents-'))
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
const { fullAccessActive, getFullAccess } = await import('../services/agent-chat/bot-full-access.js')
const { botSecretsSwitch } = await import('../services/agent-chat/bot-secret-access.js')
const { exclusionGate } = await import('../services/agent-chat/full-access-exclusions.js')
const { decoupleSecretsFromFullAccess } = await import('../db/schema/bot-secret-access.js')
const { autonomySwitchState } = await import('../services/autonomy-ladder.js')
const { AUTONOMY_LEVELS, AUTONOMY_LEVEL_SWITCHES } = await import('@operationkit/shared')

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
const fullAccess = (slug: string, enabled: boolean, extra: Record<string, unknown> = {}) => admin('PUT', `/agents/${slug}/full-access/${WS}`, { enabled, ...extra })
const secretsSwitch = (slug: string, enabled: boolean) => admin('PUT', `/agents/${slug}/secret-access/switch`, { workspace: WS, enabled })
const ladder = async (slug: string) => (await admin('GET', `/agents/${slug}/autonomy?workspace=${WS}`)).json.autonomy as Loose
const choose = (slug: string, level: string, extra: Record<string, unknown> = {}) => admin('PUT', `/agents/${slug}/autonomy`, { workspace: WS, level, ...extra })
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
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

// ── 1. Two independent switches ──

describe('Full access and secret access are two independent switches', () => {
  it('switching Full access ON no longer strips an explicit secret grant', async () => {
    const grants = [{ name: 'EXA_API_KEY', hosts: [HOSTS.EXA_API_KEY] }]
    expect((await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants, all_secrets: { enabled: false } })).status).toBe(200)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
    const before = grantRows('dev')
    logFrom = (getDb().prepare('SELECT COALESCE(MAX(id), 0) AS n FROM secret_access_log').get() as { n: number }).n

    expect((await fullAccess('dev', true)).status).toBe(200)
    expect(fullAccessActive('dev', WS)).toBe(true)
    // The grant is still stored, still listed as usable, and a real call still goes out.
    expect(grantRows('dev')).toEqual(before)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
    const panel = (await admin('GET', `/agents/dev/secret-access?workspace=${WS}`)).json.secret_access
    expect(panel).toMatchObject({ full_access_here: true, secrets_switch: { enabled: true } })
    expect(panel.secrets.find((s: Loose) => s.name === 'EXA_API_KEY').status).toMatchObject({ usable: true, via: ['bot_grant'] })
    // Switching Full access wrote nothing about secrets: no switch row, no secret log line.
    expect(switchRows()).toEqual([])
    expect(secretLog().filter(l => /switched/.test(l.detail ?? ''))).toEqual([])

    // And back off again: still the same grant.
    await fullAccess('dev', false)
    expect(grantRows('dev')).toEqual(before)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
  })

  it('switching Full access ON never grants secret access', async () => {
    // An agent an admin switched secrets off for (or one carried over with them off).
    expect((await secretsSwitch('dev', false)).json).toMatchObject({ secrets_switch: { enabled: false, is_default: false }, changed: true })
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).text).toMatch(/Secret access is switched off for Dev in growth/)

    await fullAccess('dev', true)
    const refused = await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)
    expect(refused.ok).toBe(false)
    expect(refused.text).toMatch(/needs secret access, which is switched off for Dev in growth\. Full access does not include it/)
    expect(botSecretsSwitch('dev', WS)).toMatchObject({ enabled: false, is_default: false })
    // Billing on, every other Full access setting: still no secret.
    await fullAccess('dev', true, { allow: { billing: true } })
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)
    expect((await runChatTool(ctx('dev'), 'secrets_list', {}).then(() => 'listed', e => (e as Error).message))).toMatch(/switched off/)
    expect(sent).toEqual([]) // nothing ever left the server
    // Only the admin's own switch turns it on.
    expect((await secretsSwitch('dev', true)).status).toBe(200)
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
  })

  it('switching secrets off and on again restores exactly what the agent had, and both changes are logged', async () => {
    const grants = [{ name: 'HUNTER_API_KEY', hosts: [HOSTS.HUNTER_API_KEY] }]
    await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants, all_secrets: { enabled: false } })
    const before = grantRows('dev')
    await secretsSwitch('dev', false)
    expect(grantRows('dev')).toEqual(before) // off deletes nothing
    expect((await use('dev', 'HUNTER_API_KEY', HOSTS.HUNTER_API_KEY)).ok).toBe(false)
    // An agent whose own file lists the secrets tool is switched off the same way.
    await secretsSwitch('helper', false)
    expect((await use('helper', 'CF_TOKEN', 'api.cloudflare.com')).text).toMatch(/switched off for Helper/)
    await secretsSwitch('dev', true)
    expect((await use('dev', 'HUNTER_API_KEY', HOSTS.HUNTER_API_KEY)).ok).toBe(true)
    const lines = secretLog().filter(l => l.scope === `bot:dev@${WS}` && /secret access switched/.test(l.detail))
    expect(lines.map(l => l.detail)).toEqual([
      'bot=dev workspace=growth secret access switched off (was the default: on)',
      'bot=dev workspace=growth secret access switched on',
    ])
    expect(lines.every(l => l.actor_user_id === ADMIN && l.key === '*')).toBe(true)
  })

  it('with Full access AND secrets on, the walls Full access keeps are all still there', async () => {
    await fullAccess('helper', true)
    expect(botSecretsSwitch('helper', WS).enabled).toBe(true)
    // DNS / Cloudflare Access: never.
    expect((await use('helper', 'CF_TOKEN', 'api.cloudflare.com', 'PATCH', '/client/v4/zones/z/dns_records/r')).text).toMatch(/"DNS and Cloudflare Access", which a bot with Full access can never do/)
    // Minting a key: never.
    expect((await use('helper', 'EXA_API_KEY', 'api.github.com', 'POST', '/user/keys')).text).toMatch(/"Minting or revoking keys", which a bot with Full access can never do/)
    // Billing: behind its own switch, off by default.
    expect((await use('helper', 'PAYMENTS_KEY', 'api.stripe.com', 'POST', '/v1/refunds')).text).toMatch(/"Billing", which Full access does not include/)
    // A Shared secret: never, here or anywhere, for an agent with Full access.
    expect((await use('helper', 'SHARED_API_KEY', 'api.shared.example')).text).toMatch(/Shared secret SHARED_API_KEY/)
    const listed = ((await runChatTool(ctx('helper'), 'secrets_list', {})).result as Loose).secrets.map((x: Loose) => x.name)
    expect(listed).not.toContain('SHARED_API_KEY')
    // An outside secret store through a connector: never, whatever the secret switch says.
    const store = exclusionGate({ slug: 'helper', botName: 'Helper', workspace: WS, call: { what: 'get_secret on doppler', connector: { slug: 'doppler', name: 'doppler' }, tool: 'get_secret' } })
    expect(store).toMatch(/can never do in growth\. There is no switch for it/)
    expect(sent).toEqual([])
    expect(getFullAccess('helper', WS).allow.billing).toBe(false)
  })
})

// ── 2. Existing installs ──

describe('the one-time carry-over for existing installs', () => {
  const past = '2020-01-01 00:00:00'
  it('an agent with Full access on (so no secrets before) is switched OFF; nobody else gets a row', async () => {
    const db = getDb()
    await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants: [{ name: 'EXA_API_KEY', hosts: [HOSTS.EXA_API_KEY] }] })
    await fullAccess('dev', true)
    // helper: Full access that already expired = it had its secrets back before the change.
    await fullAccess('helper', true)
    db.prepare('UPDATE agent_chat_bot_full_access SET expires_at = ? WHERE slug = ?').run(past, 'helper')
    const grants = grantRows('dev')

    const written = decoupleSecretsFromFullAccess(db)
    expect(written).toEqual([{ slug: 'dev', workspace: WS }])
    expect(switchRows()).toEqual([{ slug: 'dev', workspace: WS, enabled: 0, updated_by: 'system:decouple-migration' }])
    // dev: no secret before, no secret after. Its grant is kept for the day an admin switches it on.
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(false)
    expect(grantRows('dev')).toEqual(grants)
    expect(fullAccessActive('dev', WS)).toBe(true) // Full access itself untouched
    // helper: had secrets before (Full access expired), has them after, with no row written.
    expect(botSecretsSwitch('helper', WS)).toMatchObject({ enabled: true, is_default: true })
    expect((await use('helper', 'EXA_API_KEY', 'api.exa.ai')).ok).toBe(true)
    expect(secretLog().filter(l => /carried over/.test(l.detail)).map(l => l.scope)).toEqual([`bot:dev@${WS}`])

    // Running it again changes nothing, and it never overwrites an admin's own choice.
    expect(decoupleSecretsFromFullAccess(db)).toEqual([])
    await secretsSwitch('dev', true)
    expect(decoupleSecretsFromFullAccess(db)).toEqual([])
    expect(botSecretsSwitch('dev', WS)).toMatchObject({ enabled: true, updated_by: 'user1' })
    expect((await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok).toBe(true)
  })

  it('for every before-state, secret access after the carry-over is never wider than before', async () => {
    const db = getDb()
    // before-state = (Full access on?, an explicit grant?). "Before" follows the old rule: Full access on = no secret.
    for (const fa of [false, true]) {
      for (const grant of [false, true]) {
        for (const t of ['agent_chat_bot_secret_switch', 'agent_chat_bot_secret_grants', 'agent_chat_bot_secret_all', 'agent_chat_bot_full_access']) db.prepare(`DELETE FROM ${t}`).run()
        if (grant) await admin('PUT', '/agents/dev/secret-access', { workspace: WS, grants: [{ name: 'EXA_API_KEY', hosts: [HOSTS.EXA_API_KEY] }] })
        if (fa) await fullAccess('dev', true)
        const hadBefore = !fa // the old wall
        decoupleSecretsFromFullAccess(db)
        const hasAfter = (await use('dev', 'EXA_API_KEY', HOSTS.EXA_API_KEY)).ok
        expect(hasAfter, `full access ${fa}, grant ${grant}`).toBe(hadBefore)
      }
    }
  })
})

// ── 3. The ladder ──

describe('the Autonomy Ladder', () => {
  it('a new agent is on Ask first, and reading the ladder writes nothing', async () => {
    const v = await ladder('dev')
    expect(v).toMatchObject({ level: 'ask_first', workspace: WS, can_manage: true })
    expect(v.switches).toEqual({ scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false })
    expect(v.plans.ask_first.changes).toEqual([])
    expect(v.plans.auto_ship.needs_grant_expiry).toBe(true)
    for (const t of ['agent_chat_bot_full_access', 'agent_chat_high_agency', 'bot_full_auto', 'delegation_grants']) {
      expect(getDb().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 })
    }
  })

  it('each level sets exactly its four switches, in both directions, and never touches secret access or billing', async () => {
    await secretsSwitch('dev', false) // a marker: no level may move this
    const order = ['work_autonomously', 'auto_ship', 'work_autonomously', 'ask_first', 'auto_ship', 'ask_first'] as const
    for (const level of order) {
      const r = await choose('dev', level, { grant_expires_at: inDays(30) })
      expect(r.status, `${level}: ${r.text}`).toBe(200)
      expect(r.json.autonomy.level).toBe(level)
      const s = state('dev')
      for (const [k, want] of Object.entries(AUTONOMY_LEVEL_SWITCHES[level])) expect((s as Loose)[k], `${level}.${k}`).toBe(want)
      expect(s.other_approvals).toBe(false)
      // What the runtime itself reads agrees with the ladder.
      expect(fullAccessActive('dev', WS)).toBe(level !== 'ask_first')
      expect(getFullAccess('dev', WS).allow.billing).toBe(false)
      expect(botSecretsSwitch('dev', WS)).toMatchObject({ enabled: false, updated_by: 'user1' })
    }
    // Only merge was ever granted: no level creates a deploy or a production migration approval.
    const grants = getDb().prepare('SELECT allow_merge, allow_prod_migration, allow_deploy, standing_merge, granting_user_id, workspace FROM delegation_grants').all() as Loose[]
    expect(grants.length).toBe(2)
    for (const g of grants) expect(g).toMatchObject({ allow_merge: 1, allow_prod_migration: 0, allow_deploy: 0, standing_merge: 0, granting_user_id: ADMIN, workspace: WS })
    // Going down ended them; nothing is left active.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM delegation_grants WHERE revoked_at IS NULL').get()).toEqual({ n: 0 })
    // The helper agent was never touched by any of it.
    expect(state('helper')).toEqual({ scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false })
  })

  it('choosing the level an agent is already on changes nothing and writes no audit row', async () => {
    await choose('dev', 'work_autonomously')
    const audit = () => getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_full_access_audit').get() as { n: number }
    const n = audit().n
    const again = await choose('dev', 'work_autonomously')
    expect(again.json.applied.applied).toEqual([])
    expect(audit().n).toBe(n)
  })

  it('every switch change a level makes lands in that switch\'s own audit log', async () => {
    const db = getDb()
    // The audit tables are append-only, so read only the rows this test adds.
    const top = (t: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM ${t}`).get() as { n: number }).n
    const from = { fa: top('agent_chat_bot_full_access_audit'), auto: top('full_auto_audit'), grant: top('delegation_audit'), feed: top('activity_log') }
    await choose('dev', 'auto_ship', { grant_expires_at: inDays(14) })
    expect(db.prepare("SELECT event, actor FROM agent_chat_bot_full_access_audit WHERE slug = 'dev' AND id > ? ORDER BY id").all(from.fa)).toEqual([{ event: 'enabled', actor: 'user1' }])
    expect(db.prepare("SELECT enabled, via, actor FROM full_auto_audit WHERE slug = 'dev' AND id > ?").all(from.auto)).toEqual([{ enabled: 1, via: 'bot', actor: 'user1' }])
    expect((db.prepare("SELECT event, actor FROM delegation_audit WHERE event = 'grant_created' AND id > ?").all(from.grant) as Loose[])).toEqual([{ event: 'grant_created', actor: 'user1' }])
    const feed = db.prepare("SELECT metadata FROM activity_log WHERE metadata LIKE '%autonomy_level_changed%' AND id > ?").all(from.feed) as Loose[]
    expect(feed).toHaveLength(1)
    expect(JSON.parse(feed[0].metadata)).toMatchObject({ slug: 'dev', workspace: WS, level: 'auto_ship', actor: 'user1' })
  })

  it('Auto-ship needs an end date for the merge approval, checked before anything is switched', async () => {
    const noDate = await choose('dev', 'auto_ship')
    expect(noDate.status).toBe(400)
    expect(noDate.json).toMatchObject({ code: 'grant_expiry_required' })
    const tooLong = await choose('dev', 'auto_ship', { grant_expires_at: inDays(4000) })
    expect(tooLong.status).toBe(400)
    expect(state('dev')).toEqual({ scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false })
    expect((await choose('dev', 'no_such_level')).status).toBe(400)
  })

  it('shows Custom for switches that fit no level, and leaves them exactly as they are', async () => {
    await fullAccess('dev', true) // Full access alone: not a level
    const v = await ladder('dev')
    expect(v.level).toBe('custom')
    expect(v.switches).toMatchObject({ full_access: true, scheduled_wakes: false })
    expect(v.plans.work_autonomously.changes).toEqual([{ switch: 'scheduled_wakes', to: true }])
    expect(state('dev').full_access).toBe(true) // reading it changed nothing
    // A deploy-only approval is Custom too, and Ask first ends it.
    await fullAccess('dev', false)
    expect((await admin('POST', '/agents/dev/delegations', { workspace: WS, actions: ['deploy'], expires_at: inDays(5) })).status).toBe(201)
    expect((await ladder('dev')).level).toBe('custom')
    expect((await choose('dev', 'ask_first')).json.applied.grants_revoked).toHaveLength(1)
    expect((await ladder('dev')).level).toBe('ask_first')
  })

  it('refuses a level it cannot set, in plain words, before any switch moves', async () => {
    // An agent on the old "every workspace" setting has no list of its own, so it cannot get Full access: no level above Ask first.
    getDb().prepare("DELETE FROM agent_chat_bot_workspaces WHERE slug = 'dev'").run()
    getDb().prepare("INSERT INTO agent_chat_bot_access (slug, mode, updated_at) VALUES ('dev', 'unrestricted', datetime('now')) ON CONFLICT(slug) DO UPDATE SET mode = 'unrestricted'").run()
    const v = await ladder('dev')
    expect(v.level).toBe('ask_first')
    expect(v.plans.work_autonomously.blocked).toMatch(/Workspaces first/)
    const r = await choose('dev', 'work_autonomously')
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('level_blocked')
    expect(state('dev')).toMatchObject({ scheduled_wakes: false, full_access: false })
    // An agent with no workspace at all has no ladder to open.
    getDb().prepare("DELETE FROM agent_chat_bot_access WHERE slug = 'dev'").run()
    expect((await admin('GET', `/agents/dev/autonomy?workspace=${WS}`)).status).toBe(404)
    expect((await admin('GET', '/agents/dev/autonomy')).json.autonomy).toMatchObject({ workspace: null, level: 'custom' })
    expect((await choose('dev', 'work_autonomously')).status).toBe(404)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_high_agency WHERE enabled = 1').get()).toEqual({ n: 0 })
    expect((await admin('PUT', '/agents/dev/autonomy', { workspace: 'nowhere', level: 'ask_first' })).status).toBe(404)
    expect((await admin('GET', '/agents/ghost/autonomy')).status).toBe(404)
  })

  it('every level in the list is covered here', () => {
    expect([...AUTONOMY_LEVELS]).toEqual(['ask_first', 'work_autonomously', 'auto_ship'])
  })
})

// ── 4. Who may call ──

describe('only an admin signed in in the browser', () => {
  it('a member, an agent key, an admin Bearer token and a card session are refused on every route, and nothing changes', async () => {
    const db = getDb()
    const cardId = Number(db.prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, updated_at)
       VALUES ('wake', 'd', ?, 'working', 'task', 'general', ?, ?, 'dev', datetime('now'))`,
    ).run(WS, ADMIN, ADMIN).lastInsertRowid)
    const session = mintSessionToken({ objectiveId: cardId, workspace: WS, actingUserId: ADMIN })
    const routes: Array<[string, string, unknown?]> = [
      ['GET', `/agents/dev/autonomy?workspace=${WS}`],
      ['PUT', '/agents/dev/autonomy', { workspace: WS, level: 'auto_ship', grant_expires_at: inDays(30) }],
      ['PUT', '/agents/dev/secret-access/switch', { workspace: WS, enabled: false }],
      ['GET', `/workspaces/${WS}/secret-matrix`],
      // Changed by obj 902855 (the Full access refusal was removed from them): still browser admin only.
      ['PUT', '/agents/dev/secret-access', { workspace: WS, all_secrets: { enabled: true, mode: 'write' }, grants: [] }],
      ['POST', `/workspaces/${WS}/secret-access/grant-all`, { mode: 'write' }],
    ]
    for (const [method, p, body] of routes) {
      const who = {
        member: await call(method, p, { as: MEMBER, role: 'member', body }),
        agent_key: await call(method, p, { key: agentKey, body }),
        bearer: await call(method, p, { bearer: tokenFor(ADMIN, 'admin'), body }),
        card_session: await call(method, p, { session, body }),
      }
      for (const [name, r] of Object.entries(who)) {
        expect([401, 403], `${method} ${p} as ${name}: ${r.status}`).toContain(r.status)
        noValues(r.json)
        expect(JSON.stringify(r.json)).not.toContain('EXA_API_KEY')
      }
      expect(who.member.status).toBe(403)
      expect(who.agent_key.status).toBe(403)
      expect(who.bearer.status).toBe(403)
    }
    expect(state('dev')).toEqual({ scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false })
    expect(switchRows()).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM delegation_grants').get()).toEqual({ n: 0 })
  })

  it('the switch refuses a bad body and a workspace the agent is not in', async () => {
    expect((await admin('PUT', '/agents/dev/secret-access/switch', { workspace: WS, enabled: 'yes' })).status).toBe(400)
    expect((await admin('PUT', '/agents/dev/secret-access/switch', { workspace: 'other', enabled: true })).status).toBe(400)
    expect((await admin('PUT', '/agents/ghost/secret-access/switch', { workspace: WS, enabled: true })).status).toBe(404)
    expect(switchRows()).toEqual([])
  })
})

// ── 5. One table ──

describe('the secret access table for a workspace', () => {
  it('lists agents against secret names with the real answer per cell, and never a value', async () => {
    await secretsSwitch('dev', false)
    await fullAccess('helper', true)
    const r = await admin('GET', `/workspaces/${WS}/secret-matrix`)
    expect(r.status).toBe(200)
    const m = r.json.matrix
    expect(m.workspace).toBe(WS)
    expect(m.secrets.map((s: Loose) => s.name)).toEqual(['CF_TOKEN', 'EXA_API_KEY', 'HUNTER_API_KEY', 'PAYMENTS_KEY', 'SHARED_API_KEY'])
    expect(m.secrets.find((s: Loose) => s.name === 'SHARED_API_KEY').scope).toBe('shared')
    const dev = m.agents.find((a: Loose) => a.slug === 'dev')
    const helper = m.agents.find((a: Loose) => a.slug === 'helper')
    expect(dev).toMatchObject({ secrets_switch: { enabled: false }, full_access_here: false, usable_count: 0 })
    expect(dev.cells.EXA_API_KEY).toMatchObject({ usable: false, reason: 'secrets_switched_off' })
    // Full access is shown for context and does not decide a cell: helper still uses Workspace secrets.
    expect(helper).toMatchObject({ secrets_switch: { enabled: true, is_default: true }, full_access_here: true })
    expect(helper.cells.EXA_API_KEY).toMatchObject({ usable: true, reason: 'ok' })
    expect(helper.cells.SHARED_API_KEY).toMatchObject({ usable: false, reason: 'shared_blocked_by_full_access' })
    // Every cell agrees with a real call.
    expect((await use('helper', 'EXA_API_KEY', 'api.exa.ai')).ok).toBe(true)
    expect((await use('dev', 'EXA_API_KEY', 'api.exa.ai')).ok).toBe(false)
    // Names, reasons, hosts: no value, no length, no fragment of one.
    noValues(r.json)
    expect(r.text).not.toMatch(/fixture value/)
    const allowedSecretKeys = ['name', 'scope', 'needs_host', 'confirmed_hosts', 'known_hosts']
    for (const s of m.secrets) expect(Object.keys(s).sort()).toEqual([...allowedSecretKeys].sort())
    expect((await admin('GET', '/workspaces/nowhere/secret-matrix')).status).toBe(404)
  })
})
