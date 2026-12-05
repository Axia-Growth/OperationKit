// High Agency connector tools (obj 902337) — acceptance:
//   1. route-map : get / list / set each map to ONE REST route — registered on the
//                  agent-chat routers, on the agent surface with the tool's scope, in
//                  the OpenAPI spec and discovery, and the ONLY call the tool makes.
//                  There is no wake-now tool and the wake route stays off-surface.
//   2. reads     : through MCP, get / list show level, its meaning and the next wake,
//                  narrowed to the key's workspace list (or its person's view).
//   3. set walls : refused without agents:admin, for the legacy key, for a key whose
//                  person is not an admin, for a bot outside the key's list, for a bad
//                  level and for any field other than enabled / level / allow_cards.
//   4. set works : with agents:admin it changes only those three fields, writes the
//                  audit line with the key id + label, returns the next wake; dry_run
//                  writes nothing.
//   5. browser   : the cookie flow is unchanged (GET still has workspace_options, PUT
//                  still saves through the browser handler).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP_DB = path.join(os.tmpdir(), `cc-mcp-high-agency-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-mcp-high-agency-xxxxxxxx'
process.env.ALERTS_ENABLED = 'false'
// A dead port: nothing here may reach a live Command Center.
process.env.PORT = '59947'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-high-agency-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
delete process.env.CC_INSTALL_TIMEZONE

const { initDb, getDb } = await import('../db/index.js')
const { default: agentChatRouter } = await import('./agent-chat.js')
const { default: keysRouter, KEY_SETTABLE_FIELDS } = await import('./agent-chat-high-agency-keys.js')
const { default: agentMcpRouter, MCP_TOOLS } = await import('./agent-mcp.js')
const { HIGH_AGENCY_TOOL_ROUTES, HIGH_AGENCY_TOOLS } = await import('./agent-mcp-high-agency.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { AGENT_OPENAPI, AGENT_DISCOVERY } = await import('../api/agent-openapi.js')
const { DEFAULT_AGENT_SCOPES, AGENT_SCOPES } = await import('@operationkit/shared')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const MEMBER = 2

let server: http.Server
let baseUrl = ''
const keys: Record<string, string> = {}
const keyIds: Record<string, number> = {}

function writeBot(slug: string, yaml: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), yaml)
}

function mint(name: string, user: { id: number; role: 'admin' | 'member' }, scopes: string[], workspaces: string[] | null) {
  const k = createAgentKey(user, { label: name, scopes, workspaces })
  if (!k.ok) throw new Error(k.error)
  keys[name] = k.key.token
  keyIds[name] = k.key.id
}

const cookieFor = (id: number, role: string) =>
  `token=${jwt.sign({ id, username: id === ADMIN ? 'owner' : 'mem', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function http_(method: string, p: string, opts: { key?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.key) headers.Authorization = `Bearer ${opts.key}`
  if (opts.cookie) headers.Cookie = opts.cookie
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}
const browser = (method: string, p: string, body?: unknown) => http_(method, p, { cookie: cookieFor(ADMIN, 'admin'), body })

let rpcId = 0
async function tool(name: string, args: Record<string, unknown>, token: string): Promise<Loose> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  const r = await res.json()
  if (r.error) return { rpcError: r.error }
  const text = r.result.content[0].text as string
  if (r.result.isError) return { isError: true, text, structured: r.result.structuredContent }
  return JSON.parse(text)
}

async function toolsList(token: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} }),
  })
  return ((await res.json()).result.tools as { name: string }[]).map(t => t.name)
}

const row = (slug: string) => getDb().prepare('SELECT * FROM agent_chat_high_agency WHERE slug = ?').get(slug) as Loose
const keyAudit = () => (getDb().prepare("SELECT title, metadata FROM activity_log WHERE metadata LIKE '%\"via\":\"agent_key\"%' ORDER BY id").all() as { title: string; metadata: string }[])
  .map(r => ({ title: r.title, meta: JSON.parse(r.metadata) }))

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin')").run()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 'mem', 'x', 'member')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'Ops'), ('sales', 'Sales')").run()
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (1, 'ops', 'admin'), (1, 'sales', 'admin'), (2, 'ops', 'member')").run()
  writeBot('cto', 'name: CTO\nsystem_prompt: You own engineering.\n')
  writeBot('sdr', 'name: SDR\nsystem_prompt: You own outbound.\n')
  writeBot('temp', 'name: Temp\nsystem_prompt: Never configured.\n')
  const { seedExistingBotsOnce } = await import('../services/agent-chat/bot-workspaces.js')
  seedExistingBotsOnce(['cto', 'sdr', 'temp'])

  const admin = { id: ADMIN, role: 'admin' as const }
  mint('reader-all', admin, [...DEFAULT_AGENT_SCOPES], null)
  mint('reader-ops', admin, [...DEFAULT_AGENT_SCOPES], ['ops'])
  mint('member-reader', { id: MEMBER, role: 'member' }, [...DEFAULT_AGENT_SCOPES], null)
  mint('ha-admin', admin, ['board:read', 'agents:admin'], null)
  mint('ha-admin-ops', admin, ['board:read', 'agents:admin'], ['ops'])
  mint('ha-member', { id: MEMBER, role: 'member' }, ['board:read', 'agents:admin'], null)
  keys.legacy = issueApiKey(ADMIN).token

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/agent-chat', agentChatRouter)
  app.use('/api', agentMcpRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`

  // The browser flow sets the bots up, exactly as an admin does today.
  expect((await browser('PUT', '/agents/cto/high-agency', { enabled: true, level: 3, workspace: 'ops' })).status).toBe(200)
  expect((await browser('PUT', '/agents/sdr/high-agency', { enabled: true, level: 10, workspace: 'sales' })).status).toBe(200)
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

const EXPECTED = ['get_high_agency', 'list_high_agency', 'set_high_agency']
const sample = (template: string) => template.replace(/:[a-zA-Z]+/g, 'cto')
const openApiPath = (template: string) => template.replace(/:([a-zA-Z]+)/g, '{$1}')

function registered(router: Loose, prefix: string): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = []
  for (const layer of router.stack as Loose[]) {
    if (!layer.route) continue
    for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: `${prefix}${layer.route.path}` })
  }
  return out
}

describe('route-map: each High Agency tool maps to one REST route', () => {
  it('declares exactly these tools, registers them in MCP_TOOLS and discovery, and has no wake-now tool', () => {
    expect(Object.keys(HIGH_AGENCY_TOOL_ROUTES).sort()).toEqual(EXPECTED)
    expect(HIGH_AGENCY_TOOLS.map(t => t.name).sort()).toEqual(EXPECTED)
    for (const n of EXPECTED) {
      expect(MCP_TOOLS.find(t => t.name === n), n).toBeDefined()
      expect(AGENT_DISCOVERY.mcp.tools).toContain(n)
    }
    expect(MCP_TOOLS.filter(t => /wake/.test(t.name))).toEqual([])
    expect(MCP_TOOLS.find(t => t.name === 'get_high_agency')!.scope).toBe('board:read')
    expect(MCP_TOOLS.find(t => t.name === 'list_high_agency')!.scope).toBe('board:read')
    expect(MCP_TOOLS.find(t => t.name === 'set_high_agency')!).toMatchObject({ scope: 'agents:admin', access: 'write' })
    for (const t of HIGH_AGENCY_TOOLS) expect(t.description).toMatch(/Wake now/)
  })

  it('every mapped route is registered (method + path) on the agent-chat routers', () => {
    const routes = [...registered(keysRouter, '/api/agent-chat'), ...registered(agentChatRouter, '/api/agent-chat')]
    for (const [name, r] of Object.entries(HIGH_AGENCY_TOOL_ROUTES)) {
      expect(routes, `${name} → ${r.method} ${r.path}`).toContainEqual({ method: r.method, path: r.path })
    }
  })

  it("every mapped route is on the agent surface with exactly the tool's scope; Wake now is off-surface", () => {
    for (const t of HIGH_AGENCY_TOOLS) {
      const r = HIGH_AGENCY_TOOL_ROUTES[t.name as keyof typeof HIGH_AGENCY_TOOL_ROUTES]
      expect(requiredScope(r.method, sample(r.path), {}), `${t.name}`).toEqual({ kind: 'scope', scope: t.scope })
    }
    expect(requiredScope('POST', '/api/agent-chat/agents/cto/high-agency/wake', {})).toEqual({ kind: 'off_surface' })
  })

  it('every mapped route is in the OpenAPI spec, and agents:admin is a documented scope', () => {
    const paths = AGENT_OPENAPI.paths as Record<string, Record<string, unknown>>
    for (const r of Object.values(HIGH_AGENCY_TOOL_ROUTES)) {
      expect(paths[openApiPath(r.path)]?.[r.method.toLowerCase()], `${r.method} ${openApiPath(r.path)}`).toBeTruthy()
    }
    expect(paths['/api/agent-chat/agents/{slug}/high-agency/wake']).toBeUndefined()
    expect((AGENT_OPENAPI.components.schemas.AgentScope.enum as readonly string[])).toEqual([...AGENT_SCOPES])
    expect(AGENT_DISCOVERY.auth.scopes).toEqual([...AGENT_SCOPES])
  })

  it('agents:admin is opt-in: not in the default scope set', () => {
    expect(AGENT_SCOPES).toContain('agents:admin')
    expect(DEFAULT_AGENT_SCOPES).not.toContain('agents:admin')
    const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'default scopes' })
    expect(k.ok && k.key.scopes).not.toContain('agents:admin')
  })

  it('each tool makes exactly one REST call, and it is its mapped route', async () => {
    const args: Record<string, Record<string, unknown>> = {
      get_high_agency: { slug: 'cto' },
      list_high_agency: {},
      set_high_agency: { slug: 'cto', level: 2, filing: false },
    }
    for (const t of HIGH_AGENCY_TOOLS) {
      const calls: { method: string; path: string; body: unknown }[] = []
      await t.run(args[t.name], (async (method: string, p: string, body?: unknown) => {
        calls.push({ method, path: p, body })
        return { summary: {}, bots: [] }
      }) as Loose)
      const r = HIGH_AGENCY_TOOL_ROUTES[t.name as keyof typeof HIGH_AGENCY_TOOL_ROUTES]
      expect(calls, t.name).toHaveLength(1)
      expect(calls[0].method).toBe(r.method)
      expect(calls[0].path).toBe(sample(r.path))
      if (t.name === 'set_high_agency') expect(calls[0].body).toEqual({ level: 2, allow_cards: false })
    }
  })
})

describe('reads through MCP', () => {
  it('get_high_agency shows on/off, the level and what it means, workspace, filing, permissions, next wake (ISO + local) and loops', async () => {
    const s = await tool('get_high_agency', { slug: 'cto' }, keys['reader-all'])
    expect(s).toMatchObject({
      slug: 'cto', name: 'CTO', enabled: true, level: 3, runs_per_day: 6, workspace: 'ops', filing: true,
      permissions: { file_and_run_one_project: true, propose_workflows: true, max_new_projects_per_wake: 1 },
      paused: null, last_wake: null, loops_enabled: false,
    })
    expect(s.level_meaning).toBe('Level 3 of 10: 6 times a day (every 4 hours)')
    expect(Number.isNaN(Date.parse(s.next_wake.at))).toBe(false)
    expect(s.next_wake.at).toMatch(/Z$/)
    expect(s.next_wake.timezone).toBe('America/New_York')
    expect(s.next_wake.local).toMatch(/\(America\/New_York\)$/)
  })

  it('a bot with no High Agency setting reads as off, with no next wake', async () => {
    const s = await tool('get_high_agency', { slug: 'temp' }, keys['reader-all'])
    expect(s).toMatchObject({ slug: 'temp', enabled: false, workspace: null, next_wake: null })
  })

  it('a key with a workspace list reads only bots that wake in its list', async () => {
    expect((await tool('get_high_agency', { slug: 'cto' }, keys['reader-ops'])).workspace).toBe('ops')
    const out = await tool('get_high_agency', { slug: 'sdr' }, keys['reader-ops'])
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/Error 404/)
  })

  it('a key with no list reads what its person may see', async () => {
    expect((await tool('get_high_agency', { slug: 'cto' }, keys['member-reader'])).enabled).toBe(true)
    expect((await tool('get_high_agency', { slug: 'sdr' }, keys['member-reader'])).isError).toBe(true)
  })

  it('list_high_agency: one row per configured bot, narrowed the same way', async () => {
    const all = await tool('list_high_agency', {}, keys['reader-all'])
    expect(all.bots.map((b: Loose) => b.slug).sort()).toEqual(['cto', 'sdr'])
    expect(all.enabled_count).toBe(2)
    const sdr = all.bots.find((b: Loose) => b.slug === 'sdr')
    expect(sdr).toMatchObject({ name: 'SDR', enabled: true, level: 10, level_meaning: 'Level 10 of 10: Every hour', workspace: 'sales', filing: true, paused: false, last_wake: null })
    expect(sdr.next_wake.at).toMatch(/Z$/)
    expect((await tool('list_high_agency', {}, keys['reader-ops'])).bots.map((b: Loose) => b.slug)).toEqual(['cto'])
    expect((await tool('list_high_agency', {}, keys['member-reader'])).bots.map((b: Loose) => b.slug)).toEqual(['cto'])
  })

  it('a key without agents:admin is not shown set_high_agency in tools/list; with it, it is', async () => {
    const plain = await toolsList(keys['reader-all'])
    expect(plain).toContain('get_high_agency')
    expect(plain).toContain('list_high_agency')
    expect(plain).not.toContain('set_high_agency')
    expect(await toolsList(keys['ha-admin'])).toContain('set_high_agency')
  })
})

describe('set_high_agency: who may change it', () => {
  it('a key without agents:admin gets missing_scope agents:admin and nothing changes', async () => {
    const before = row('cto')
    const out = await tool('set_high_agency', { slug: 'cto', level: 9 }, keys['reader-all'])
    expect(out.isError).toBe(true)
    expect(out.structured).toMatchObject({ status: 403, missing_scope: 'agents:admin' })
    expect(row('cto')).toEqual(before)
  })

  it('the legacy key is refused, over MCP and over REST', async () => {
    const before = row('cto')
    const out = await tool('set_high_agency', { slug: 'cto', level: 9 }, keys.legacy)
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/legacy full-access key/)
    const r = await http_('PUT', '/agents/cto/high-agency', { key: keys.legacy, body: { level: 9 } })
    expect(r.status).toBe(403)
    expect(r.json).toMatchObject({ code: 'named_key_required', missing_scope: 'agents:admin' })
    expect(row('cto')).toEqual(before)
  })

  it('a key whose person is not an install admin is refused, even holding agents:admin', async () => {
    const out = await tool('set_high_agency', { slug: 'cto', level: 9 }, keys['ha-member'])
    expect(out.isError).toBe(true)
    expect(out.structured).toMatchObject({ status: 403, code: 'admin_required' })
    expect(row('cto').level).toBe(3)
  })

  it('a bot that wakes outside the key\'s workspace list is refused', async () => {
    const out = await tool('set_high_agency', { slug: 'sdr', enabled: false }, keys['ha-admin-ops'])
    expect(out.isError).toBe(true)
    expect(out.structured).toMatchObject({ status: 403, workspace: 'sales' })
    expect(row('sdr').enabled).toBe(1)
  })

  it('a bad level is refused (out of range, fraction, string)', async () => {
    for (const level of [0, 11, 2.5, '5']) {
      const out = await tool('set_high_agency', { slug: 'cto', level }, keys['ha-admin'])
      expect(out.isError, String(level)).toBe(true)
      expect(out.structured, String(level)).toMatchObject({ status: 400, code: 'bad_level' })
    }
    expect(row('cto').level).toBe(3)
  })

  it('only enabled / level / allow_cards may be sent: workspace, permissions and resume are refused', async () => {
    expect([...KEY_SETTABLE_FIELDS]).toEqual(['enabled', 'level', 'allow_cards'])
    for (const body of [{ workspace: 'sales' }, { allow_workflows: false }, { resume: true }, { level: 4, run_as_user_id: 2 }]) {
      const r = await http_('PUT', '/agents/cto/high-agency', { key: keys['ha-admin'], body })
      expect(r.status, JSON.stringify(body)).toBe(400)
      expect(r.json.code).toBe('field_not_allowed')
    }
    expect(row('cto')).toMatchObject({ level: 3, workspace: 'ops', allow_workflows: 1 })
  })

  it('a bot with no wake workspace yet cannot be switched on by a key (the workspace is chosen in the browser)', async () => {
    const out = await tool('set_high_agency', { slug: 'temp', enabled: true }, keys['ha-admin'])
    expect(out.structured).toMatchObject({ status: 409, code: 'no_wake_workspace' })
    expect(row('temp')).toBeUndefined()
  })

  it('a call with nothing to change is a 400', async () => {
    const out = await tool('set_high_agency', { slug: 'cto' }, keys['ha-admin'])
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/Error 400/)
  })
})

describe('set_high_agency: what it changes', () => {
  it('dry_run checks and previews, and writes nothing', async () => {
    const before = row('cto')
    const auditBefore = keyAudit().length
    const out = await tool('set_high_agency', { slug: 'cto', level: 10, dry_run: true }, keys['ha-admin'])
    expect(out).toMatchObject({ dry_run: true, written: false, would_change: { level: { from: 3, to: 10 } } })
    expect(out.would_be).toMatchObject({ enabled: true, level: 10, runs_per_day: 24, filing: true })
    expect(out.would_be.next_wake.at).toMatch(/Z$/)
    expect(out.current.level).toBe(3)
    expect(row('cto')).toEqual(before)
    expect(keyAudit()).toHaveLength(auditBefore)
  })

  it('with agents:admin it changes only enabled / level / filing, audited as the key, and returns the next wake', async () => {
    const before = row('cto')
    const out = await tool('set_high_agency', { slug: 'cto', level: 7, filing: false }, keys['ha-admin'])
    expect(out).toMatchObject({ dry_run: false, written: true, changed: { level: { from: 3, to: 7 }, allow_cards: { from: true, to: false } } })
    expect(out.high_agency).toMatchObject({ enabled: true, level: 7, filing: false, workspace: 'ops', runs_per_day: 16 })
    expect(out.high_agency.next_wake.at).toMatch(/Z$/)

    const after = row('cto')
    expect(after).toMatchObject({ level: 7, allow_cards: 0, enabled: 1 })
    // Everything else is untouched.
    for (const f of ['workspace', 'allow_workflows', 'run_as_user_id', 'routine_id']) expect(after[f], f).toEqual(before[f])
    expect(after.updated_by).toBe('owner via ha-admin')
    // The wake routine follows the new level (16 wakes a day).
    const routine = getDb().prepare('SELECT cron_expr, enabled FROM routines WHERE id = ?').get(after.routine_id) as Loose
    expect(routine.enabled).toBe(1)
    expect(routine.cron_expr.split(' ')[1].split(',')).toHaveLength(16)

    const audit = keyAudit().at(-1)!
    expect(audit.title).toMatch(/High Agency on for CTO \(level 7/)
    expect(audit.meta).toMatchObject({
      kind: 'high_agency_changed', slug: 'cto', enabled: true, level: 7, allow_cards: false,
      actor: 'owner via ha-admin', via: 'agent_key', agent_key_id: keyIds['ha-admin'], agent_key_label: 'ha-admin',
      before: { enabled: true, level: 3, allow_cards: true },
    })
  })

  it('a filing-only change is audited too', async () => {
    const n = keyAudit().length
    await tool('set_high_agency', { slug: 'cto', filing: true }, keys['ha-admin'])
    expect(row('cto').allow_cards).toBe(1)
    expect(keyAudit()).toHaveLength(n + 1)
    expect(keyAudit().at(-1)!.meta).toMatchObject({ allow_cards: true, before: { allow_cards: false } })
  })

  it('turning it off stops the routine and leaves no next wake; a key in the bot\'s workspace may do it', async () => {
    const out = await tool('set_high_agency', { slug: 'cto', enabled: false }, keys['ha-admin-ops'])
    expect(out.high_agency).toMatchObject({ enabled: false, next_wake: null, workspace: 'ops' })
    expect(row('cto')).toMatchObject({ enabled: 0, workspace: 'ops' })
    const routine = getDb().prepare('SELECT enabled FROM routines WHERE id = ?').get(row('cto').routine_id) as Loose
    expect(routine.enabled).toBe(0)
    expect(keyAudit().at(-1)!.meta).toMatchObject({ enabled: false, agent_key_label: 'ha-admin-ops' })
  })
})

describe('the browser flow is unchanged', () => {
  it('a cookie admin still reads the panel payload with workspace_options and saves through the browser handler', async () => {
    const g = await browser('GET', '/agents/cto/high-agency')
    expect(g.status).toBe(200)
    expect(g.json.workspace_options).toEqual(['ops', 'sales'])
    expect(g.json.summary).toBeUndefined()
    const p = await browser('PUT', '/agents/cto/high-agency', { enabled: true, level: 2, workspace: 'ops', allow_workflows: false })
    expect(p.status).toBe(200)
    expect(p.json.high_agency).toMatchObject({ enabled: true, level: 2, allow_workflows: false, updated_by: 'owner' })
    expect(p.json.written).toBeUndefined()
  })

  it('Wake now stays browser-only: a key with every scope is refused', async () => {
    const r = await http_('POST', '/agents/cto/high-agency/wake', { key: keys['ha-admin'] })
    expect(r.status).toBe(403)
    expect(r.json.missing_scope).toBeNull()
  })
})
