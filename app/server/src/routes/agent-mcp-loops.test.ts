// Loops connector tools (obj 902218, docs/design/LOOPS.md §5.3) — acceptance:
//   1. route-map : each loop MCP tool maps to exactly one REST route — registered on
//                  the loops router, on the agent surface with the tool's scope, in
//                  the OpenAPI spec, and the ONLY call the tool makes.
//   2. no-close  : close / send back / drop / reopen have no tool and are off the
//                  agent surface (a full-scope key gets 403, missing_scope null).
//   3. mcp-e2e   : from an MCP client with a cc_live_ key acting as_bot: start a loop,
//                  the duplicate guard answers possible_duplicate (not an error),
//                  post an update, link a card, edit it, read counts and older
//                  timeline pages, complete it.
//   4. shared key: a key with NO workspace list (obj 902335) lists and starts loops
//                  within what its person sees, and loops_status answers while off.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'

// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP_DB = path.join(os.tmpdir(), `cc-mcp-loops-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-mcp-loops-xxxxxxxxxxxx'
process.env.ALERTS_ENABLED = 'false'
process.env.AGENT_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mcp-loops-agents-'))
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { default: agentMcpRouter, MCP_TOOLS, LOOP_TOOL_ROUTES } = await import('./agent-mcp.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { AGENT_OPENAPI, AGENT_DISCOVERY } = await import('../api/agent-openapi.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = { id: 1, role: 'admin' as const }
const WS = 'ws-a'

let server: http.Server
let baseUrl = ''
let botKey = ''
let sharedAdminKey = ''
let sharedMemberKey = ''
const MEMBER = { id: 2, role: 'member' as const }
const WS_B = 'ws-b'

const EXPECTED_LOOP_TOOLS = [
  'add_loop_helper', 'complete_loop', 'get_loop', 'get_loop_timeline', 'handoff_loop', 'link_loop_cards', 'list_loops',
  'loop_summary', 'loops_status', 'post_loop_update', 'remove_loop_helper', 'start_loop', 'unlink_loop_card', 'update_loop',
]

function registeredLoopRoutes(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = []
  for (const layer of (loopsRouter as Loose).stack as Loose[]) {
    if (!layer.route) continue
    for (const m of Object.keys(layer.route.methods)) {
      out.push({ method: m.toUpperCase(), path: `/api/loops${layer.route.path === '/' ? '' : layer.route.path}` })
    }
  }
  return out
}
const sample = (template: string) => template.replace(/:[a-zA-Z]+/g, '7')
const openApiPath = (template: string) => template.replace(/:([a-zA-Z]+)/g, '{$1}')

let rpcId = 0
async function rpc(method: string, params: unknown, token = botKey): Promise<Loose> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  expect(res.status).toBe(200)
  return res.json()
}
async function tool(name: string, args: Record<string, unknown>, token = botKey): Promise<Loose> {
  const r = await rpc('tools/call', { name, arguments: args }, token)
  if (r.error) return { rpcError: r.error }
  const text = r.result.content[0].text as string
  if (r.result.isError) return { isError: true, text, structured: r.result.structuredContent }
  return JSON.parse(text)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)").run(WS, WS)
  setLoopBotDepsForTest({
    installedBotSlugs: () => ['dev-bot', 'legal-bot'],
    botWorkspaceAllowlist: () => null,
    botMayUseWorkspace: () => true,
  })
  const k = createAgentKey(ADMIN, { label: 'loop connector', workspaces: [WS] })
  if (!k.ok) throw new Error(k.error)
  botKey = k.key.token
  // obj 902335: the shared connector keys have NO workspace list.
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (2, 'member', 'x', 'member')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)").run(WS_B, WS_B)
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (2, ?, 'member', 'all')").run(WS)
  const shared = createAgentKey(ADMIN, { label: 'OpKit shared', workspaces: null })
  const sharedM = createAgentKey(MEMBER, { label: 'member shared', workspaces: null })
  if (!shared.ok || !sharedM.ok) throw new Error('key mint failed')
  sharedAdminKey = shared.key.token
  sharedMemberKey = sharedM.key.token

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/loops', loopsRouter)
  app.use('/api', agentMcpRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('route-map: each loop MCP tool maps to one REST route', () => {
  const loopTools = () => MCP_TOOLS.filter(t => t.name in LOOP_TOOL_ROUTES)

  it('the declared map lists exactly these tools, every one is registered, and discovery advertises them', () => {
    expect(Object.keys(LOOP_TOOL_ROUTES).sort()).toEqual(EXPECTED_LOOP_TOOLS)
    expect(loopTools().map(t => t.name).sort()).toEqual(EXPECTED_LOOP_TOOLS)
    expect(MCP_TOOLS.filter(t => /loop/.test(t.name)).map(t => t.name).sort()).toEqual(EXPECTED_LOOP_TOOLS)
    for (const n of EXPECTED_LOOP_TOOLS) expect(AGENT_DISCOVERY.mcp.tools).toContain(n)
  })

  it('every mapped route is registered on the real loops router (method + path)', () => {
    const routes = registeredLoopRoutes()
    for (const [name, r] of Object.entries(LOOP_TOOL_ROUTES)) {
      expect(routes, `${name} → ${r.method} ${r.path}`).toContainEqual({ method: r.method, path: r.path })
    }
  })

  it("every mapped route is on the agent surface with exactly the tool's scope", () => {
    for (const t of loopTools()) {
      const r = LOOP_TOOL_ROUTES[t.name as keyof typeof LOOP_TOOL_ROUTES]
      expect(requiredScope(r.method, sample(r.path), {}), `${t.name} → ${r.method} ${r.path}`).toEqual({ kind: 'scope', scope: t.scope })
    }
  })

  it('every loops route a key may call is documented in the OpenAPI spec', () => {
    const paths = AGENT_OPENAPI.paths as Record<string, Record<string, unknown>>
    for (const r of registeredLoopRoutes()) {
      const rule = requiredScope(r.method, sample(r.path), {})
      if (rule.kind !== 'scope') continue
      expect(paths[openApiPath(r.path)]?.[r.method.toLowerCase()], `${r.method} ${openApiPath(r.path)}`).toBeTruthy()
    }
  })

  it('each tool makes exactly one REST call, and it is its mapped route', async () => {
    const args: Record<string, Record<string, unknown>> = {
      list_loops: {},
      get_loop: { id: 'L-7' },
      start_loop: { title: 't', goal: 'g' },
      post_loop_update: { id: 7, body: 'b' },
      link_loop_cards: { id: 7, card_ids: [1] },
      unlink_loop_card: { id: 7, card_id: 7 },
      add_loop_helper: { id: 7, bot: 'legal-bot' },
      remove_loop_helper: { id: 7, bot: '7' },
      handoff_loop: { id: 7, to_bot: 'legal-bot' },
      complete_loop: { id: 7, summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }], as_bot: 'dev-bot' },
      update_loop: { id: 'L-7', goal: 'g2' },
      loop_summary: {},
      get_loop_timeline: { id: 7, before: 3 },
      loops_status: {},
    }
    for (const t of loopTools()) {
      const calls: { method: string; path: string }[] = []
      await t.run(args[t.name], async (method, p) => {
        calls.push({ method, path: p.split('?')[0] })
        return {}
      })
      const r = LOOP_TOOL_ROUTES[t.name as keyof typeof LOOP_TOOL_ROUTES]
      expect(calls, t.name).toEqual([{ method: r.method, path: sample(r.path) }])
    }
  })
})

describe('no-close: a person signs a loop off in the browser, never a tool or a key', () => {
  it('there is no close / send-back / drop / reopen tool', () => {
    const names = MCP_TOOLS.map(t => t.name)
    for (const n of names) expect(n).not.toMatch(/(close|drop|reopen|send_back)_loop|loop_(close|drop|reopen|send_back)/)
  })

  it('a full-scope key calling the routes directly is 403 with missing_scope null', async () => {
    const full = createAgentKey(ADMIN, { label: 'full', workspaces: [WS], scopes: ['board:read', 'board:write', 'board:start', 'board:cancel', 'board:done', 'board:delete'] })
    if (!full.ok) throw new Error(full.error)
    for (const a of ['close', 'send-back', 'drop', 'reopen']) {
      const res = await fetch(`${baseUrl}/api/loops/1/${a}`, { method: 'POST', headers: { Authorization: `Bearer ${full.key.token}`, 'Content-Type': 'application/json' }, body: '{}' })
      expect(res.status, a).toBe(403)
      expect((await res.json()).missing_scope).toBeNull()
    }
  })
})

describe('mcp-e2e: a connector acting as its bot', () => {
  it('while loops are switched off, a tool returns the refusal as a tool error, and loops_status says off', async () => {
    const r = await tool('list_loops', {})
    expect(r.isError).toBe(true)
    expect(r.text).toContain('403')
    expect(r.structured.code).toBe('loops_disabled')
    const off = await tool('loops_status', {})
    expect(off.enabled).toBe(false)
    expect(off.note).toMatch(/switched off/)
    getDb().prepare("UPDATE settings SET value = '1' WHERE key = 'loops_enabled'").run()
    expect((await tool('loops_status', {})).enabled).toBe(true)
  })

  it('start → duplicate guard → update → link → complete', async () => {
    const started = await tool('start_loop', { title: 'Knowledge base update', goal: 'Memory redesign shipped', as_bot: 'dev-bot', idempotency_key: 'kb-1' })
    expect(started.confirmation).toMatch(/^Started L-\d+ "Knowledge base update"\.$/)
    expect(started).toMatchObject({ owner_bot: 'dev-bot', state: 'open', workspace: WS })
    const id = started.id as number

    const retry = await tool('start_loop', { title: 'Knowledge base update', goal: 'Memory redesign shipped', as_bot: 'dev-bot', idempotency_key: 'kb-1' })
    expect(retry).toMatchObject({ reused: true, id })

    const dup = await tool('start_loop', { title: 'Knowledge-base updates', goal: 'x', as_bot: 'dev-bot' })
    expect(dup.isError).toBeUndefined()
    expect(dup).toMatchObject({ started: false, possible_duplicate: { id } })

    const upd = await tool('post_loop_update', { id: `L-${id}`, body: 'Done: schema. Next: ingest.', as_bot: 'dev-bot' })
    expect(upd).toMatchObject({ kind: 'update', id })

    const c = getDb().prepare(
      "INSERT INTO objectives (title, description, workspace, status, type, category, created_by, origin) VALUES ('Schema', '', ?, 'done', 'task', 'general', 1, 'manual')",
    ).run(WS)
    const cardId = Number(c.lastInsertRowid)
    const link = await tool('link_loop_cards', { id, card_ids: [cardId], as_bot: 'dev-bot' })
    expect(link.linked).toEqual([cardId])

    const listed = await tool('list_loops', { owner_bot: 'dev-bot' })
    expect(listed.loops.map((l: Loose) => l.id)).toContain(id)
    const got = await tool('get_loop', { id })
    expect(got.cards.map((x: Loose) => x.id)).toEqual([cardId])
    expect(got.timeline.length).toBeGreaterThan(0)

    // obj 902335: edit the goal (recorded on the timeline), read counts, page the timeline.
    const edited = await tool('update_loop', { id: `L-${id}`, goal: 'Memory redesign shipped and documented', as_bot: 'dev-bot' })
    expect(edited.confirmation).toMatch(/^Updated L-\d+ \(goal\)\.$/)
    expect(edited.goal).toBe('Memory redesign shipped and documented')
    const nothing = await tool('update_loop', { id })
    expect(nothing.isError).toBe(true)
    const summary = await tool('loop_summary', { workspace: WS })
    expect(summary.counts).toMatchObject({ closed: 0, dropped: 0 })
    expect(summary.active).toBeGreaterThanOrEqual(1)
    const page = await tool('get_loop_timeline', { id })
    expect(page.loop_id).toBe(id)
    expect(page.events.map((e: Loose) => e.kind)).toContain('goal_changed')
    expect(page).toHaveProperty('next_before')

    const asPerson = await tool('complete_loop', { id, summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }] })
    expect(asPerson.isError).toBe(true)
    const done = await tool('complete_loop', { id, summary: 'Shipped', outcomes: [{ criterion: 'Memory redesign', evidence: `card #${cardId}` }], as_bot: 'dev-bot' })
    expect(done).toMatchObject({ state: 'review', display_status: 'review' })
    expect(done.confirmation).toContain('waits for a person')
  })
})

describe('shared key: a key with no workspace list acts as its person (obj 902335)', () => {
  it("an admin's shared key lists and starts loops as its bot, in any workspace", async () => {
    const started = await tool('start_loop', { title: 'Shared key loop', goal: 'Works without a list', workspace: WS_B, as_bot: 'dev-bot', idempotency_key: 'shared-1' }, sharedAdminKey)
    expect(started.isError, JSON.stringify(started)).toBeUndefined()
    expect(started).toMatchObject({ workspace: WS_B, owner_bot: 'dev-bot' })
    const listed = await tool('list_loops', {}, sharedAdminKey)
    expect(listed.loops.map((l: Loose) => l.workspace)).toEqual(expect.arrayContaining([WS, WS_B]))
    const counts = await tool('loop_summary', {}, sharedAdminKey)
    expect(counts.active).toBeGreaterThanOrEqual(2)
  })

  it("a member's shared key sees only the member's workspaces and cannot start a loop elsewhere", async () => {
    const listed = await tool('list_loops', {}, sharedMemberKey)
    expect(listed.isError).toBeUndefined()
    expect(listed.loops.length).toBeGreaterThan(0)
    expect(listed.loops.every((l: Loose) => l.workspace === WS)).toBe(true)
    const bLoop = getDb().prepare('SELECT id FROM loops WHERE workspace = ? LIMIT 1').get(WS_B) as { id: number }
    const hidden = await tool('get_loop', { id: bLoop.id }, sharedMemberKey)
    expect(hidden.isError).toBe(true)
    expect(hidden.text).toContain('404')
    const refused = await tool('start_loop', { title: 'Not mine', goal: 'x', workspace: WS_B, as_bot: 'dev-bot' }, sharedMemberKey)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('403')
    const unknown = await tool('list_loops', { workspace: 'no-such-ws' }, sharedMemberKey)
    expect(unknown.isError).toBe(true)
    expect(unknown.structured.code).toBe('workspace_not_found')
  })
})
